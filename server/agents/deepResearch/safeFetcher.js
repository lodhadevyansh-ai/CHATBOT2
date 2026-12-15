import http from 'http';
import https from 'https';
import net from 'net';
import zlib from 'zlib';
import dns from 'dns/promises';

/**
 * Phase 4.6: SSRF-Safe Public Source Fetcher
 *
 * Security guarantees:
 * 1. Allows ONLY http: and https: URLs without embedded credentials.
 * 2. Blocks localhost, loopback, private IPv4/IPv6, link-local, multicast,
 *    cloud metadata endpoints (169.254.169.254, metadata.google.internal, etc.),
 *    and internal hostname suffixes (.local, .internal, .localhost).
 * 3. DNS-rebinding resistant: resolves all A/AAAA records pre-flight, rejects if
 *    ANY record is non-public, and pins the exact validated IP address into Node's
 *    http/https `lookup` hook so no second uncontrolled DNS lookup occurs.
 * 4. Manual redirect handling with loop detection, max redirect cap, and full
 *    URL + domain + DNS revalidation on every hop.
 * 5. Enforces allowed/blocked server domain policies, content-type allow-list
 *    (`text/html`, `text/plain`), streaming byte caps on raw & decompressed bodies,
 *    and hard timeouts + AbortSignal cancellation.
 */

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);
const ALLOWED_CONTENT_TYPES = new Set(['text/html', 'text/plain']);
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const BUILTIN_BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  '169.254.169.254'
]);
const BUILTIN_BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.localdomain'];
const USER_AGENT = 'ChatbotDeepResearchBot/1.0 (+public-read-only)';

export const FETCH_ERROR_CODES = Object.freeze({
  INVALID_URL: 'INVALID_URL',
  BLOCKED_DOMAIN: 'BLOCKED_DOMAIN',
  PRIVATE_IP: 'PRIVATE_IP',
  DNS_ERROR: 'DNS_ERROR',
  REDIRECT_REJECTED: 'REDIRECT_REJECTED',
  REDIRECT_LOOP: 'REDIRECT_LOOP',
  TIMEOUT: 'TIMEOUT',
  UNSUPPORTED_CONTENT_TYPE: 'UNSUPPORTED_CONTENT_TYPE',
  RESPONSE_TOO_LARGE: 'RESPONSE_TOO_LARGE',
  ABORTED: 'ABORTED',
  HTTP_ERROR: 'HTTP_ERROR',
  NETWORK_ERROR: 'NETWORK_ERROR'
});

function createFetchError(code, message) {
  const err = new Error(message);
  err.code = code;
  err.isSafeFetchError = true;
  return err;
}

function normalizeHostname(rawHost) {
  if (typeof rawHost !== 'string') return '';
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  // Strip trailing DNS root dot
  host = host.replace(/\.+$/, '');
  return host;
}

function parseIpv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    acc = (acc * 256) + n;
  }
  return acc >>> 0;
}

function isPrivateOrReservedIpv4(ip) {
  const num = parseIpv4ToInt(ip);
  if (num === null) return true;
  const first = (num >>> 24) & 0xff;
  const second = (num >>> 16) & 0xff;
  const third = (num >>> 8) & 0xff;

  if (first === 0) return true; // 0.0.0.0/8 (this network)
  if (first === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (first === 127) return true; // 127.0.0.0/8 (loopback)
  if (first === 169 && second === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (first === 192 && second === 0 && third === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (first === 192 && second === 0 && third === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (first === 192 && second === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (first === 198 && (second === 18 || second === 19)) return true; // 198.18.0.0/15 (benchmark)
  if (first === 198 && second === 51 && third === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (first === 203 && second === 0 && third === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (first >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255
  return false;
}

function expandIpv6(rawIp) {
  const ip = rawIp.toLowerCase().split('%')[0];
  // Handle IPv4-mapped IPv6 e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1
  const v4MappedMatch = ip.match(/^(.*):(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  let work = ip;
  if (v4MappedMatch) {
    const v4Int = parseIpv4ToInt(v4MappedMatch[2]);
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    work = `${v4MappedMatch[1]}:${hi}:${lo}`;
  }

  const halves = work.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 0) return null;

  const groups = halves.length === 2
    ? [...left, ...Array(missing).fill('0'), ...right]
    : left;
  if (groups.length !== 8) return null;

  const nums = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    nums.push(Number.parseInt(g, 16));
  }
  return nums;
}

function isPrivateOrReservedIpv6(ip) {
  const groups = expandIpv6(ip);
  if (!groups) return true;

  const isAllZero = groups.every((g) => g === 0);
  if (isAllZero) return true; // :: unspecified
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true; // ::1 loopback

  // IPv4-mapped ::ffff:0:0/96 -> validate embedded IPv4!
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const a = (groups[6] >>> 8) & 0xff;
    const b = groups[6] & 0xff;
    const c = (groups[7] >>> 8) & 0xff;
    const d = groups[7] & 0xff;
    return isPrivateOrReservedIpv4(`${a}.${b}.${c}.${d}`);
  }

  // fc00::/7 (Unique Local Address)
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-local)
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  // ff00::/8 (Multicast)
  if ((groups[0] & 0xff00) === 0xff00) return true;
  // 2001:db8::/32 (Documentation)
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) return true;

  return false;
}

/**
 * Returns true if `ip` is private, loopback, link-local, multicast, metadata, or invalid.
 */
export function isPrivateOrReservedIp(ip) {
  if (typeof ip !== 'string' || !ip.trim()) return true;
  const clean = ip.trim().split('%')[0];
  const version = net.isIP(clean);
  if (version === 4) return isPrivateOrReservedIpv4(clean);
  if (version === 6) return isPrivateOrReservedIpv6(clean);
  return true;
}

/**
 * Exact or strict subdomain domain match (immune to suffix tricks like evil-example.com).
 */
export function matchesDomainRule(hostname, rule) {
  const h = normalizeHostname(hostname);
  const r = normalizeHostname(rule);
  if (!h || !r) return false;
  return h === r || h.endsWith(`.${r}`);
}

/**
 * Validates URL syntax, protocol, credentials, hostname, and server domain policy.
 */
export function validatePublicUrl(rawUrl, { allowedDomains = [], blockedDomains = [] } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, code: FETCH_ERROR_CODES.INVALID_URL, message: 'URL is required.' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, code: FETCH_ERROR_CODES.INVALID_URL, message: 'Malformed URL.' };
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return {
      ok: false,
      code: FETCH_ERROR_CODES.INVALID_URL,
      message: 'Only HTTP and HTTPS URLs are permitted.'
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: FETCH_ERROR_CODES.INVALID_URL,
      message: 'URLs containing embedded credentials are not permitted.'
    };
  }

  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname) {
    return { ok: false, code: FETCH_ERROR_CODES.INVALID_URL, message: 'URL hostname is missing.' };
  }

  if (BUILTIN_BLOCKED_HOSTNAMES.has(hostname) || BUILTIN_BLOCKED_SUFFIXES.some((suf) => hostname.endsWith(suf))) {
    return {
      ok: false,
      code: FETCH_ERROR_CODES.BLOCKED_DOMAIN,
      message: 'Access to internal or reserved hostnames is blocked.'
    };
  }

  if (net.isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      return {
        ok: false,
        code: FETCH_ERROR_CODES.PRIVATE_IP,
        message: 'Access to private or reserved IP addresses is blocked.'
      };
    }
  }

  if (Array.isArray(blockedDomains) && blockedDomains.some((rule) => matchesDomainRule(hostname, rule))) {
    return {
      ok: false,
      code: FETCH_ERROR_CODES.BLOCKED_DOMAIN,
      message: 'This domain is blocked by server policy.'
    };
  }

  if (Array.isArray(allowedDomains) && allowedDomains.length > 0) {
    const allowed = allowedDomains.some((rule) => matchesDomainRule(hostname, rule));
    if (!allowed) {
      return {
        ok: false,
        code: FETCH_ERROR_CODES.BLOCKED_DOMAIN,
        message: 'This domain is not in the server allowed-domains policy.'
      };
    }
  }

  // Strip fragment for canonical URL
  parsed.hash = '';
  return {
    ok: true,
    url: parsed.toString(),
    parsed,
    hostname
  };
}

/**
 * Resolves DNS for a validated hostname and ensures EVERY returned IP is public.
 * Returns the pinned `{ address, family }` to be used directly by the HTTP socket.
 */
export async function resolveAndValidateHost(hostname, { dnsLookupFn = dns.lookup } = {}) {
  const cleanHost = normalizeHostname(hostname);
  const literalVersion = net.isIP(cleanHost);
  if (literalVersion !== 0) {
    if (isPrivateOrReservedIp(cleanHost)) {
      throw createFetchError(FETCH_ERROR_CODES.PRIVATE_IP, 'Private or reserved IP address is not allowed.');
    }
    return { address: cleanHost, family: literalVersion };
  }

  let records;
  try {
    records = await dnsLookupFn(cleanHost, { all: true, verbatim: true });
  } catch {
    throw createFetchError(FETCH_ERROR_CODES.DNS_ERROR, 'Failed to resolve target hostname.');
  }

  const list = Array.isArray(records) ? records : records ? [records] : [];
  if (list.length === 0) {
    throw createFetchError(FETCH_ERROR_CODES.DNS_ERROR, 'No DNS records found for target hostname.');
  }

  // Reject if ANY resolved address is private/reserved (prevents dual-homed / rebinding bypass)
  for (const rec of list) {
    if (!rec?.address || isPrivateOrReservedIp(rec.address)) {
      throw createFetchError(
        FETCH_ERROR_CODES.PRIVATE_IP,
        'Target hostname resolved to a private or reserved network address.'
      );
    }
  }

  const primary = list[0];
  return {
    address: primary.address,
    family: primary.family || net.isIP(primary.address) || 4
  };
}

function parseContentType(rawHeader) {
  if (typeof rawHeader !== 'string') return '';
  return rawHeader.split(';')[0].trim().toLowerCase();
}

function executeSinglePinnedRequest({
  parsedUrl,
  pinnedAddress,
  pinnedFamily,
  timeoutMs,
  maxBytes,
  signal,
  requestImpl
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createFetchError(FETCH_ERROR_CODES.ABORTED, 'Fetch aborted before start.'));
      return;
    }

    const isHttps = parsedUrl.protocol === 'https:';
    const transport = requestImpl || (isHttps ? https.request : http.request);
    let settled = false;
    let totalTimer = null;

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      if (totalTimer) clearTimeout(totalTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(result);
    };

    const reqOptions = {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'GET',
      headers: {
        Host: parsedUrl.host,
        'User-Agent': USER_AGENT,
        Accept: 'text/html, text/plain;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        Connection: 'close'
      },
      ...(isHttps ? { servername: parsedUrl.hostname } : {}),
      // Pin DNS directly to the already-validated public IP (no second DNS lookup!)
      lookup: (_host, opts, cb) => {
        if (typeof opts === 'function') {
          opts(null, pinnedAddress, pinnedFamily);
          return;
        }
        if (opts && opts.all) {
          cb(null, [{ address: pinnedAddress, family: pinnedFamily }]);
          return;
        }
        cb(null, pinnedAddress, pinnedFamily);
      }
    };

    const req = transport(reqOptions, (res) => {
      const statusCode = res.statusCode || 0;
      const locationHeader = res.headers?.location;

      if (REDIRECT_STATUS_CODES.has(statusCode) && typeof locationHeader === 'string' && locationHeader.trim()) {
        res.resume();
        finish(null, {
          isRedirect: true,
          statusCode,
          location: locationHeader.trim()
        });
        return;
      }

      if (statusCode < 200 || statusCode >= 300) {
        res.resume();
        finish(createFetchError(FETCH_ERROR_CODES.HTTP_ERROR, `Remote server returned HTTP ${statusCode}.`));
        return;
      }

      const contentType = parseContentType(res.headers?.['content-type']);
      if (!ALLOWED_CONTENT_TYPES.has(contentType)) {
        res.destroy();
        finish(
          createFetchError(
            FETCH_ERROR_CODES.UNSUPPORTED_CONTENT_TYPE,
            `Unsupported content type "${contentType || 'unknown'}".`
          )
        );
        return;
      }

      const declaredLength = Number.parseInt(res.headers?.['content-length'] || '', 10);
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        res.destroy();
        finish(
          createFetchError(
            FETCH_ERROR_CODES.RESPONSE_TOO_LARGE,
            `Response exceeds maximum allowed size of ${maxBytes} bytes.`
          )
        );
        return;
      }

      const encoding = String(res.headers?.['content-encoding'] || '').trim().toLowerCase();
      let rawBytes = 0;
      let decodedBytes = 0;
      const chunks = [];

      let streamToRead = res;
      let decompressor = null;
      if (encoding === 'gzip') {
        decompressor = zlib.createGunzip();
      } else if (encoding === 'deflate') {
        decompressor = zlib.createInflate();
      } else if (encoding === 'br') {
        decompressor = zlib.createBrotliDecompress();
      }

      if (decompressor) {
        res.on('data', (rawChunk) => {
          rawBytes += rawChunk.length;
          if (rawBytes > maxBytes) {
            res.destroy();
            decompressor.destroy();
            finish(
              createFetchError(
                FETCH_ERROR_CODES.RESPONSE_TOO_LARGE,
                `Compressed response exceeds maximum allowed size of ${maxBytes} bytes.`
              )
            );
          }
        });
        res.pipe(decompressor);
        streamToRead = decompressor;
      }

      streamToRead.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        decodedBytes += buf.length;
        if (decodedBytes > maxBytes) {
          res.destroy();
          if (decompressor) decompressor.destroy();
          finish(
            createFetchError(
              FETCH_ERROR_CODES.RESPONSE_TOO_LARGE,
              `Response body exceeds maximum allowed size of ${maxBytes} bytes.`
            )
          );
          return;
        }
        chunks.push(buf);
      });

      streamToRead.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        finish(null, {
          isRedirect: false,
          statusCode,
          contentType,
          byteLength: decodedBytes,
          body
        });
      });

      streamToRead.on('error', () => {
        finish(createFetchError(FETCH_ERROR_CODES.NETWORK_ERROR, 'Failed while reading response stream.'));
      });
    });

    const onAbort = () => {
      req.destroy();
      finish(createFetchError(FETCH_ERROR_CODES.ABORTED, 'Fetch aborted by caller.'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    totalTimer = setTimeout(() => {
      req.destroy();
      finish(createFetchError(FETCH_ERROR_CODES.TIMEOUT, `Request timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    if (typeof totalTimer.unref === 'function') {
      totalTimer.unref();
    }

    req.on('error', () => {
      finish(createFetchError(FETCH_ERROR_CODES.NETWORK_ERROR, 'Network error while fetching source.'));
    });

    req.end();
  });
}

/**
 * Safely fetches a public HTTP/HTTPS webpage with DNS pinning, redirect validation,
 * domain rules, content-type enforcement, and streaming byte limits.
 */
export async function safeFetchUrl(
  rawUrl,
  {
    timeoutMs = 8_000,
    maxBytes = 512 * 1024,
    maxRedirects = 3,
    allowedDomains = [],
    blockedDomains = [],
    signal = null,
    dnsLookupFn = dns.lookup,
    requestImpl = null
  } = {}
) {
  const startedAt = Date.now();
  const visited = new Set();
  let currentUrl = rawUrl;
  let redirectCount = 0;

  while (true) {
    if (signal?.aborted) {
      return {
        ok: false,
        url: currentUrl,
        durationMs: Date.now() - startedAt,
        error: { code: FETCH_ERROR_CODES.ABORTED, message: 'Fetch aborted.' }
      };
    }

    const validated = validatePublicUrl(currentUrl, { allowedDomains, blockedDomains });
    if (!validated.ok) {
      return {
        ok: false,
        url: currentUrl,
        durationMs: Date.now() - startedAt,
        error: {
          code: redirectCount > 0 ? FETCH_ERROR_CODES.REDIRECT_REJECTED : validated.code,
          message: redirectCount > 0 ? `Redirect destination rejected: ${validated.message}` : validated.message
        }
      };
    }

    if (visited.has(validated.url)) {
      return {
        ok: false,
        url: validated.url,
        durationMs: Date.now() - startedAt,
        error: { code: FETCH_ERROR_CODES.REDIRECT_LOOP, message: 'Redirect loop detected.' }
      };
    }
    visited.add(validated.url);

    let pinned;
    try {
      pinned = await resolveAndValidateHost(validated.hostname, { dnsLookupFn });
    } catch (dnsErr) {
      const code =
        redirectCount > 0 && dnsErr.code === FETCH_ERROR_CODES.PRIVATE_IP
          ? FETCH_ERROR_CODES.REDIRECT_REJECTED
          : (dnsErr.code || FETCH_ERROR_CODES.DNS_ERROR);
      return {
        ok: false,
        url: validated.url,
        durationMs: Date.now() - startedAt,
        error: {
          code,
          message: dnsErr.message || 'Hostname validation failed.'
        }
      };
    }

    const elapsed = Date.now() - startedAt;
    const remainingTimeout = Math.max(100, timeoutMs - elapsed);

    try {
      const res = await executeSinglePinnedRequest({
        parsedUrl: validated.parsed,
        pinnedAddress: pinned.address,
        pinnedFamily: pinned.family,
        timeoutMs: remainingTimeout,
        maxBytes,
        signal,
        requestImpl
      });

      if (res.isRedirect) {
        if (redirectCount >= maxRedirects) {
          return {
            ok: false,
            url: validated.url,
            durationMs: Date.now() - startedAt,
            error: {
              code: FETCH_ERROR_CODES.REDIRECT_REJECTED,
              message: `Exceeded maximum redirect limit of ${maxRedirects}.`
            }
          };
        }
        let nextUrl;
        try {
          nextUrl = new URL(res.location, validated.url).toString();
        } catch {
          return {
            ok: false,
            url: validated.url,
            durationMs: Date.now() - startedAt,
            error: { code: FETCH_ERROR_CODES.REDIRECT_REJECTED, message: 'Invalid redirect URL.' }
          };
        }
        redirectCount += 1;
        currentUrl = nextUrl;
        continue;
      }

      return {
        ok: true,
        url: validated.url,
        domain: validated.hostname,
        statusCode: res.statusCode,
        contentType: res.contentType,
        byteLength: res.byteLength,
        body: res.body,
        redirectCount,
        durationMs: Date.now() - startedAt,
        retrievedAt: new Date().toISOString()
      };
    } catch (err) {
      return {
        ok: false,
        url: validated.url,
        durationMs: Date.now() - startedAt,
        error: {
          code: err?.code || FETCH_ERROR_CODES.NETWORK_ERROR,
          message: err?.isSafeFetchError ? err.message : 'Failed to fetch source.'
        }
      };
    }
  }
}

export default safeFetchUrl;
