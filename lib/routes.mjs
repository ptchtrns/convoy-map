// Shared by the Node server (server.mjs) and the Cloudflare Worker (worker/index.mjs):
// route validation and the mapping from site paths to upstream map data.

// Map data (tiles + metadata) from https://github.com/nulijiazaizhong/ETS2-map-toolkit (MIT),
// pinned to a commit so cached tiles stay consistent.
export const MAP_DATA_REF = '25fd399657dc8058d613ce55775f29530ea2f6f0';
const MAP_VERSION = '1.62';
export const upstreamBase = (ref = MAP_DATA_REF) =>
  `https://raw.githubusercontent.com/nulijiazaizhong/ETS2-map-toolkit/${ref}/data/maps/${MAP_VERSION}/ETS2`;
const SOURCES = new Set(['TMP', 'Europe', 'TMP_Promods', 'Europe_Promods']);
const META_FILES = new Set(['TileMapInfo.json', 'Cities.json', 'Background.json', 'Background.png']);

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
export const mimeFor = (file) => MIME[file.slice(file.lastIndexOf('.'))] || 'application/octet-stream';

/** Upstream path for /tiles/<source>/<z>/<x>/<y>.png or /meta/<source>/<file>, or null if not allowed. */
export function mapDataPath(path) {
  let m = path.match(/^\/tiles\/(\w+)\/(\d{1,2})\/(\d{1,4})\/(\d{1,4})\.png$/);
  if (m && SOURCES.has(m[1])) return `${m[1]}/${m[2]}/${m[3]}/${m[4]}.png`;
  m = path.match(/^\/meta\/(\w+)\/([\w.]+)$/);
  if (m && SOURCES.has(m[1]) && META_FILES.has(m[2])) return `metadata/${m[1]}/${m[2]}`;
  return null;
}

export const MAX_BODY = 16 * 1024 * 1024;
const MAX_POINTS = 5000;
const MAX_LEG_POINTS = 500000; // road geometry across all legs of one route
const MAX_REST_STOPS = 100;
const MAX_COUNTRIES = 100;
export const ROUTE_PATH = /^\/api\/routes\/([a-z0-9-]{1,64})$/;
export const PRESET_ID = /^[a-z0-9-]{1,64}$/;

const isPoint = (p) => Array.isArray(p) && p.length === 2 && p.every((n) => Number.isFinite(n) && Math.abs(n) < 1e6);

/** Error message for an invalid route body, or null when valid. */
export function validateRoute(body) {
  if (!body || typeof body !== 'object') return 'body must be an object';
  if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 100) return 'name must be 1-100 chars';
  if (typeof body.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(body.color)) return 'color must be #rrggbb';
  if (!Array.isArray(body.points) || body.points.length > MAX_POINTS) return `points must be an array of at most ${MAX_POINTS}`;
  if (!body.points.every(isPoint)) return 'each point must be [x, y] game coordinates';
  if (body.followRoads !== undefined && typeof body.followRoads !== 'boolean') return 'followRoads must be a boolean';
  if (body.legs !== undefined) {
    // legs[i]: road geometry between points[i] and points[i + 1], or null when drawn straight
    if (!Array.isArray(body.legs) || body.legs.length !== Math.max(0, body.points.length - 1)) {
      return 'legs must have one entry per pair of consecutive points';
    }
    let total = 0;
    for (const leg of body.legs) {
      if (leg === null) continue;
      if (!Array.isArray(leg) || !leg.every(isPoint)) return 'each leg must be null or an array of [x, y] points';
      total += leg.length;
    }
    if (total > MAX_LEG_POINTS) return `legs may hold at most ${MAX_LEG_POINTS} points`;
  }
  if (body.restStops !== undefined) {
    if (!Array.isArray(body.restStops) || body.restStops.length > MAX_REST_STOPS) {
      return `restStops must be an array of at most ${MAX_REST_STOPS}`;
    }
    const valid = (s) => s && typeof s.name === 'string' && s.name.trim() && s.name.length <= 100 && isPoint(s.point);
    if (!body.restStops.every(valid)) return 'each rest stop must be { name: 1-100 chars, point: [x, y] }';
  }
  if (body.countries !== undefined) {
    // where the route enters each country, in driving order, starting with the first country
    if (!Array.isArray(body.countries) || body.countries.length > MAX_COUNTRIES) {
      return `countries must be an array of at most ${MAX_COUNTRIES}`;
    }
    const valid = (c) => c && typeof c.code === 'string' && /^[a-z]{2}$/.test(c.code) && isPoint(c.point);
    if (!body.countries.every(valid)) return 'each country must be { code: two lowercase letters, point: [x, y] }';
  }
  return null;
}

/** Stored route built from a validated body; unknown fields are dropped. */
export function toRoute(id, body) {
  const route = { id, name: body.name.trim(), color: body.color, points: body.points, updatedAt: Date.now() };
  if (body.followRoads) route.followRoads = true;
  if (body.followRoads && body.legs) route.legs = body.legs;
  if (body.restStops?.length) route.restStops = body.restStops.map((s) => ({ name: s.name.trim(), point: s.point }));
  if (body.countries?.length) route.countries = body.countries.map((c) => ({ code: c.code, point: c.point }));
  return route;
}

// Route list entry without leg geometry; clients fetch a single route for that.
export const summary = ({ legs, ...rest }) => rest;

/** Read-only event route from presets/<id>.json; throws if invalid so a bad preset never ships. */
export function toPreset(id, body) {
  if (!PRESET_ID.test(id)) throw new Error(`preset file name must be [a-z0-9-]: ${id}`);
  const error = validateRoute(body);
  if (error) throw new Error(`invalid preset ${id}: ${error}`);
  return { ...body, id, preset: true, updatedAt: 0 };
}
