import { config } from '../config/index.js';
import { TOOL_SCOPES } from './permissions.js';
import { createToolError } from './executeTool.js';

/**
 * Phase 4.1: Real Weather Tool
 *
 * Uses OpenWeatherMap when `WEATHER_API_KEY` is configured, otherwise uses the
 * free, official Open-Meteo Geocoding + Forecast APIs (no API key required).
 * Never fabricates weather data when the API fails, times out, or location is invalid.
 */

const WMO_WEATHER_CODES = Object.freeze({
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
    observedAt: typeof data.dt === 'number' ? new Date(data.dt * 1000).toISOString() : null,
    source: 'OpenWeatherMap'
  };
}

async function fetchOpenMeteo({ location, units, fetchFn, signal }) {
  const geoUrl =
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(location)}&count=1&language=en&format=json`;
  const geoRes = await fetchFn(geoUrl, { signal });
  if (geoRes.status === 429) {
    throw createToolError('RATE_LIMITED', 'Weather geocoding API rate limit exceeded.', { status: 429 });
  }
  if (!geoRes.ok) {
    throw createToolError('EXTERNAL_API_ERROR', `Weather geocoding API returned HTTP ${geoRes.status}.`, { status: 502 });
  }

  const geoData = await geoRes.json();
  const place = Array.isArray(geoData?.results) ? geoData.results[0] : null;
  if (!place || typeof place.latitude !== 'number' || typeof place.longitude !== 'number') {
    throw createToolError('LOCATION_NOT_FOUND', `Weather location "${location}" was not found.`, { status: 404 });
  }

  const isImperial = units === 'imperial';
  const tempUnitParam = isImperial ? 'fahrenheit' : 'celsius';
  const windUnitParam = isImperial ? 'mph' : 'kmh';
  const forecastUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}` +
    `&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m` +
    `&temperature_unit=${tempUnitParam}&wind_speed_unit=${windUnitParam}`;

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

  return {
    location: [place.name, place.admin1, place.country].filter(Boolean).join(', '),
    temperature: current.temperature_2m,
    feelsLike: typeof current.apparent_temperature === 'number' ? current.apparent_temperature : null,
    temperatureUnit: isImperial ? '°F' : '°C',
    condition: WMO_WEATHER_CODES[current.weather_code] || 'Unknown',
    humidityPercent: typeof current.relative_humidity_2m === 'number' ? current.relative_humidity_2m : null,
    windSpeed: typeof current.wind_speed_10m === 'number' ? current.wind_speed_10m : null,
    windUnit: isImperial ? 'mph' : 'km/h',
    observedAt: typeof current.time === 'string' ? current.time : null,
    source: 'Open-Meteo'
  };
}

export const weatherTool = {
  name: 'get_weather',
  category: 'weather',
  description: 'Retrieve live current weather conditions (temperature, feels-like, condition, humidity, wind speed) for a city or location.',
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
      fetchFn,
      signal: context.signal
    });
  }
};

export default weatherTool;
