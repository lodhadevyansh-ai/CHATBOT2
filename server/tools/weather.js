import { config } from '../config/index.js';
import { TOOL_SCOPES } from './permissions.js';
import { createToolError } from './executeTool.js';

/**
 * Live Weather Tool (Phase 4.1 + Live Forecast & Ambiguity Upgrade)
 *
 * Uses OpenWeatherMap when `WEATHER_API_KEY` is configured, otherwise uses the
 * free, official Open-Meteo Geocoding + Forecast APIs (no API key required).
 * Returns current conditions + 7-day daily forecast, local timezone/timestamp,
 * precipitation, and explicit ambiguity candidates when a city name is ambiguous.
 * Never fabricates weather data when the API fails, times out, or location is invalid.
 */

export const WMO_WEATHER_CODES = Object.freeze({
  0: 'Clear sky',
  1: 'Mainly clear',
  2: 'Partly cloudy',
  3: 'Overcast',
  45: 'Fog',
  48: 'Depositing rime fog',
  51: 'Light drizzle',
  53: 'Moderate drizzle',
  55: 'Dense drizzle',
  61: 'Slight rain',
  63: 'Moderate rain',
  65: 'Heavy rain',
  71: 'Slight snow fall',
  73: 'Moderate snow fall',
  75: 'Heavy snow fall',
  80: 'Slight rain showers',
  81: 'Moderate rain showers',
  82: 'Violent rain showers',
  95: 'Thunderstorm',
  96: 'Thunderstorm with slight hail',
  99: 'Thunderstorm with heavy hail'
});

/**
 * Detects whether a user prompt is asking for live weather or forecast data.
 */
export function detectWeatherQuery(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) return false;
  const p = prompt.trim().toLowerCase();
  // Exclude static educational weather questions
  if (/^(what\s+is|explain|how\s+does|define)\s+(a|an|the)?\s*(weather|rain|cyclone|humidity|monsoon|climate|forecasting)\b/i.test(p) && !/\b(in|at|for|today|tomorrow|weekend|right now|currently)\b/i.test(p)) {
    return false;
  }
  return (
    /\b(weather|forecast|temperature|temp|humidity|wind\s+speed|rain|raining|snow|snowing|sunny|cloudy|heatwave|umbrella)\b/i.test(p) &&
    /\b(in|at|for|of|today|tomorrow|tonight|weekend|this\s+week|right\s+now|currently|outside|compare)\b/i.test(p)
  );
}

/**
 * Extracts one or more requested locations from a weather prompt.
 * Supports single locations ("weather in Pune", "temperature in London right now")
 * and multi-city comparisons ("Compare today's weather in Pune and Bengaluru").
 */
export function extractWeatherLocations(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) return [];
  const cleaned = prompt
    .trim()
    .replace(/[?!.]+$/g, '')
    .replace(/\b(right\s+now|today|tomorrow|tonight|this\s+weekend|next\s+week|this\s+week|currently|now|please)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Match "in/for/at <location(s)>"
  const match = /\b(?:in|for|at|of)\s+([a-zA-Z\u00C0-\u024F\s,.-]+)$/i.exec(cleaned);
  if (!match || !match[1]) return [];

  const rawTail = match[1]
    .replace(/\b(weather|forecast|temperature|rain)\b/gi, '')
    .trim();
  if (!rawTail) return [];

  // Split comparisons like "Pune and Bengaluru" or "London vs Paris"
  const parts = rawTail
    .split(/\s+(?:and|vs\.?|versus|&)\s+/i)
    .map((s) => s.replace(/^[,.\s]+|[,.\s]+$/g, '').trim())
    .filter((s) => s.length >= 2 && s.length <= 80);

  return Array.from(new Set(parts)).slice(0, 4);
}

function isAmbiguousGeocode(query, results) {
  if (!Array.isArray(results) || results.length < 2) return false;
  // If the user already specified a comma/region qualifier (e.g. "Springfield, Illinois"), treat top match as disambiguated
  if (query.includes(',')) return false;

  const qNorm = query.trim().toLowerCase();
  const exactMatches = results.filter((r) => String(r?.name || '').trim().toLowerCase() === qNorm);
  if (exactMatches.length < 2) return false;

  const topPop = Number(exactMatches[0]?.population) || 0;
  const secondPop = Number(exactMatches[1]?.population) || 0;

  // If the primary city dominates by >= 3x population (e.g., London UK vs London Ontario, Pune India), do not ask for clarification
  if (topPop > 0 && secondPop > 0 && topPop >= secondPop * 3) {
    return false;
  }
  if (topPop >= 500_000 && secondPop < 200_000) {
    return false;
  }

  // Multiple distinct regions/countries with comparable size -> ambiguous
  const regions = new Set(exactMatches.slice(0, 4).map((r) => `${r.admin1 || ''}|${r.country || ''}`));
  return regions.size >= 2;
}

async function fetchOpenWeather({ location, units, apiKey, fetchFn, signal }) {
  const owmUnits = units === 'imperial' ? 'imperial' : 'metric';
  const url =
    `https://api.openweathermap.org/data/2.5/weather?q=${encodeURIComponent(location)}` +
    `&units=${owmUnits}&appid=${encodeURIComponent(apiKey)}`;

  const res = await fetchFn(url, { signal });
  if (res.status === 404) {
    throw createToolError('LOCATION_NOT_FOUND', `Weather location "${location}" was not found.`, { status: 404 });
  }
  if (res.status === 401 || res.status === 403) {
    throw createToolError('PROVIDER_AUTH_ERROR', 'Weather API authentication failed.', { status: 502 });
  }
  if (res.status === 429) {
    throw createToolError('RATE_LIMITED', 'Weather API rate limit exceeded. Try again later.', { status: 429 });
  }
  if (!res.ok) {
    throw createToolError('EXTERNAL_API_ERROR', `Weather API returned HTTP ${res.status}.`, { status: 502 });
  }

  const data = await res.json();
  if (!data || !data.main || typeof data.main.temp !== 'number') {
    throw createToolError('MALFORMED_RESPONSE', 'Weather API returned an unexpected response.', { status: 502 });
  }

  const tempUnit = owmUnits === 'imperial' ? '°F' : '°C';
  const windUnit = owmUnits === 'imperial' ? 'mph' : 'm/s';

  return {
    location: [data.name, data.sys?.country].filter(Boolean).join(', ') || location,
    temperature: data.main.temp,
    feelsLike: typeof data.main.feels_like === 'number' ? data.main.feels_like : null,
    temperatureUnit: tempUnit,
    condition: data.weather?.[0]?.description || 'Unknown',
    humidityPercent: typeof data.main.humidity === 'number' ? data.main.humidity : null,
    windSpeed: typeof data.wind?.speed === 'number' ? data.wind.speed : null,
    windUnit,
    precipitationMm: typeof data.rain?.['1h'] === 'number' ? data.rain['1h'] : 0,
    observedAt: typeof data.dt === 'number' ? new Date(data.dt * 1000).toISOString() : null,
    timezone: null,
    forecast: [],
    source: 'OpenWeatherMap'
  };
}

async function fetchOpenMeteo({ location, units, includeForecast = true, fetchFn, signal }) {
  const geoUrl =
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(location)}&count=5&language=en&format=json`;
  const geoRes = await fetchFn(geoUrl, { signal });
  if (geoRes.status === 429) {
    throw createToolError('RATE_LIMITED', 'Weather geocoding API rate limit exceeded.', { status: 429 });
  }
  if (!geoRes.ok) {
    throw createToolError('EXTERNAL_API_ERROR', `Weather geocoding API returned HTTP ${geoRes.status}.`, { status: 502 });
  }

  const geoData = await geoRes.json();
  const results = Array.isArray(geoData?.results) ? geoData.results : [];
  const place = results[0] || null;
  if (!place || typeof place.latitude !== 'number' || typeof place.longitude !== 'number') {
    throw createToolError('LOCATION_NOT_FOUND', `Weather location "${location}" was not found.`, { status: 404 });
  }

  if (isAmbiguousGeocode(location, results)) {
    return {
      ambiguous: true,
      query: location,
      candidates: results.slice(0, 5).map((r) => ({
        name: [r.name, r.admin1, r.country].filter(Boolean).join(', '),
        country: r.country || null,
        admin1: r.admin1 || null,
        population: r.population || null
      })),
      source: 'Open-Meteo'
    };
  }

  const isImperial = units === 'imperial';
  const tempUnitParam = isImperial ? 'fahrenheit' : 'celsius';
  const windUnitParam = isImperial ? 'mph' : 'kmh';
  const dailyParams = includeForecast
    ? '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max&forecast_days=7'
    : '';
  const forecastUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}` +
    `&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m` +
    `${dailyParams}&timezone=auto&temperature_unit=${tempUnitParam}&wind_speed_unit=${windUnitParam}`;

  const wxRes = await fetchFn(forecastUrl, { signal });
  if (wxRes.status === 429) {
    throw createToolError('RATE_LIMITED', 'Weather forecast API rate limit exceeded.', { status: 429 });
  }
  if (!wxRes.ok) {
    throw createToolError('EXTERNAL_API_ERROR', `Weather forecast API returned HTTP ${wxRes.status}.`, { status: 502 });
  }

  const wxData = await wxRes.json();
  const current = wxData?.current;
  if (!current || typeof current.temperature_2m !== 'number') {
    throw createToolError('MALFORMED_RESPONSE', 'Weather forecast API returned an unexpected response.', { status: 502 });
  }

  const daily = wxData?.daily;
  const forecast = [];
  if (daily && Array.isArray(daily.time)) {
    for (let i = 0; i < daily.time.length; i++) {
      forecast.push({
        date: daily.time[i],
        condition: WMO_WEATHER_CODES[daily.weather_code?.[i]] || 'Unknown',
        tempMax: typeof daily.temperature_2m_max?.[i] === 'number' ? daily.temperature_2m_max[i] : null,
        tempMin: typeof daily.temperature_2m_min?.[i] === 'number' ? daily.temperature_2m_min[i] : null,
        precipitationMm: typeof daily.precipitation_sum?.[i] === 'number' ? daily.precipitation_sum[i] : null,
        precipitationProbabilityPercent:
          typeof daily.precipitation_probability_max?.[i] === 'number'
            ? daily.precipitation_probability_max[i]
            : null
      });
    }
  }

  return {
    ambiguous: false,
    location: [place.name, place.admin1, place.country].filter(Boolean).join(', '),
    timezone: wxData?.timezone || place.timezone || null,
    temperature: current.temperature_2m,
    feelsLike: typeof current.apparent_temperature === 'number' ? current.apparent_temperature : null,
    temperatureUnit: isImperial ? '°F' : '°C',
    condition: WMO_WEATHER_CODES[current.weather_code] || 'Unknown',
    humidityPercent: typeof current.relative_humidity_2m === 'number' ? current.relative_humidity_2m : null,
    windSpeed: typeof current.wind_speed_10m === 'number' ? current.wind_speed_10m : null,
    windUnit: isImperial ? 'mph' : 'km/h',
    precipitationMm: typeof current.precipitation === 'number' ? current.precipitation : null,
    observedAt: typeof current.time === 'string' ? current.time : null,
    forecast,
    source: 'Open-Meteo'
  };
}

export const weatherTool = {
  name: 'get_weather',
  category: 'weather',
  description: 'Retrieve live current weather conditions and 7-day forecast (temperature, feels-like, condition, humidity, wind speed, precipitation, local time) for a city or location.',
  requiresAuth: false,
  timeout: 8000,
  permissionScope: TOOL_SCOPES.WEATHER_READ,
  inputSchema: {
    type: 'object',
    properties: {
      location: {
        type: 'string',
        minLength: 1,
        maxLength: 120,
        description: 'City or location name (e.g. "Tokyo", "Pune, India").'
      },
      units: {
        type: 'string',
        enum: ['metric', 'imperial'],
        default: 'metric',
        description: 'Temperature and wind units: "metric" (°C, km/h) or "imperial" (°F, mph).'
      }
    },
    required: ['location'],
    additionalProperties: false
  },
  async execute(args, context = {}) {
    const location = args.location.trim();
    if (!location) {
      throw createToolError('INVALID_INPUT', 'Location must be a non-empty string.');
    }

    const fetchFn = context.fetchImpl || globalThis.fetch;
    const apiKey = context.deps?.weatherApiKey ?? config.tools.weatherApiKey;

    if (apiKey) {
      return fetchOpenWeather({
        location,
        units: args.units || 'metric',
        apiKey,
        fetchFn,
        signal: context.signal
      });
    }

    return fetchOpenMeteo({
      location,
      units: args.units || 'metric',
      includeForecast: true,
      fetchFn,
      signal: context.signal
    });
  }
};

export default weatherTool;
