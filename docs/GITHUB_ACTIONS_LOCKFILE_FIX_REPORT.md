# GitHub Actions Lockfile Fix Report — `Missing: gcp-metadata@7.0.1 from lock file`

**Date:** 2026-12-20  
**Scope:** Repair `package-lock.json` mismatch causing `npm ci` `EUSAGE` failure in GitHub Actions (Node 22 LTS / npm 10.9.x) and `Dockerfile` (`node:22-alpine`).

---

## 1. Root Cause Analysis

- `@google/genai@2.16.0` (via `google-auth-library@10.9.1`) hoists **`gcp-metadata@8.1.2`** to `node_modules/gcp-metadata`.
- Both **`mongodb@7.5.0`** (nested under `mongoose@9.9.1`) and **`mongodb@7.10.1`** (nested under `mongodb-memory-server-core@12.1.0`) declare an optional peer dependency: `peerDependencies: { "gcp-metadata": "^7.0.1" }` (`optional: true`).
- The previous `package-lock.json` was generated locally with **Node `v26.4.0` / npm `11.17.0`**, which omitted nested `gcp-metadata@7.0.1` entries when overriding the optional peer conflict (`npm warn ERESOLVE overriding peer dependency ... Found: gcp-metadata@undefined`).
- GitHub Actions (using `.nvmrc` = Node `22` LTS, bundled with **npm `10.9.x`**) and `Dockerfile` (`node:22-alpine`) enforce strict lockfile reconciliation in npm 10 Arborist, which rejected the missing nested optional `gcp-metadata@7.0.1` entries with:
  ```text
  npm error code EUSAGE
  npm error Missing: gcp-metadata@7.0.1 from lock file
  npm error Missing: gcp-metadata@7.0.1 from lock file
  ```
- Reproduced locally with `npx --yes npm@10.9.2 ci --dry-run` (`exit 1` with the exact same two `Missing: gcp-metadata@7.0.1` lines).

---

## 2. Repair Approach

- Synchronized `package-lock.json` in place using npm 10 (`npx --yes npm@10.9.2 install --package-lock-only`), matching the exact Node 22 LTS / npm 10 resolver used by GitHub Actions and `Dockerfile`.
- **No changes to `package.json`** (did **not** add `gcp-metadata` as a direct dependency; did **not** upgrade unrelated packages; did **not** replace `npm ci` with `npm install`).
- Diff summary: `package-lock.json | 102 +++--- (33 insertions(+), 69 deletions(-))`.

---

## 3. Compatibility & Verification Results

- **Tooling versions verified:** Node `v26.4.0` (local npm `11.17.0`) and npm `10.9.2` (matching Node 22 LTS in `.nvmrc`, `.github/workflows/ci.yml`, `.github/workflows/deploy.yml`, and `Dockerfile`).
- **Docker & CI consistency:** Both `.github/workflows/ci.yml` and `Dockerfile` continue using strict `npm ci` (and `npm ci --omit=dev`) against the same root `package-lock.json`.

| Command | Result | Notes |
|---|---|---|
| `npx --yes npm@10.9.2 ci --dry-run` | **PASS** (`exit 0`) | Matches GitHub Actions / Node 22 LTS `npm ci` — resolves both nested `gcp-metadata@7.0.1` entries |
| `npm ci` (local npm `11.17.0`) | **PASS** (`exit 0`) | Clean full install of 738 packages |
| `npm ls gcp-metadata` | **Verified** | Shows `gcp-metadata@8.1.2` under `google-auth-library` and optional peer range `^7.0.1` on `mongodb` (expected optional peer mismatch warning only) |
| `npm run lint` | **PASS** | 0 errors, 0 warnings |
| `npm run build` | **PASS** | Clean Vite production build (631 modules, 8.27s) |
| `npm run test:vitest` | **PASS** | 19/19 files, 88/88 tests (35.16s) |
| `docker build` | **BLOCKED** | Local Docker Desktop Linux Engine daemon is stopped; validated statically via `Dockerfile` (`node:22-alpine` + `npm ci`) |
