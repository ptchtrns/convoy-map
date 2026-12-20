// ETS2 Navigator server: static files, cached map tiles/metadata, saved routes.
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';

// Map data (tiles + metadata) from https://github.com/nulijiazaizhong/ETS2-map-toolkit (MIT),
// pinned to a commit so cached tiles stay consistent. Override with MAP_DATA_REF=main.
const MAP_DATA_REF = process.env.MAP_DATA_REF || '25fd399657dc8058d613ce55775f29530ea2f6f0';
const MAP_VERSION = '1.62';
const UPSTREAM = `https://raw.githubusercontent.com/nulijiazaizhong/ETS2-map-toolkit/${MAP_DATA_REF}/data/maps/${MAP_VERSION}/ETS2`;
const SOURCES = new Set(['TMP', 'Europe', 'TMP_Promods', 'Europe_Promods']);
const META_FILES = new Set(['TileMapInfo.json', 'Cities.json', 'Background.json', 'Background.png']);

const CACHE_DIR = join(ROOT, 'cache', MAP_DATA_REF);
const ROUTES_FILE = join(ROOT, 'data', 'routes.json');
const PRESETS_DIR = join(ROOT, 'presets');
const STATIC_MOUNTS = [
  ['/vendor/leaflet/', join(ROOT, 'node_modules', 'leaflet', 'dist')],
  ['/roadgraph/', join(ROOT, 'roadgraph')], // built locally by `npm run build:roads`
  ['/', join(ROOT, 'public')],
];
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
const MAX_BODY = 16 * 1024 * 1024;
const MAX_POINTS = 5000;
const MAX_LEG_POINTS = 500000; // road geometry across all legs of one route
const MAX_REST_STOPS = 100;

// ---------- upstream cache ----------

const inflight = new Map();

async function cachedUpstream(relPath) {
  const file = join(CACHE_DIR, relPath);
  try {
    return await readFile(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (!inflight.has(relPath)) {
    const job = (async () => {
      const res = await fetch(`${UPSTREAM}/${relPath}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`upstream ${res.status} for ${relPath}`);
      const buf = Buffer.from(await res.arrayBuffer());
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, buf);
      await rename(tmp, file);
      return buf;
    })().finally(() => inflight.delete(relPath));
    inflight.set(relPath, job);
  }
  return inflight.get(relPath);
}

// ---------- routes store ----------

let writeChain = Promise.resolve();

async function loadRoutes() {
  try {
    return JSON.parse(await readFile(ROUTES_FILE, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

// Serialize read-modify-write cycles so concurrent requests cannot lose updates.
function mutateRoutes(fn) {
  const run = writeChain.then(async () => {
    const routes = await loadRoutes();
    const result = fn(routes);
    await mkdir(dirname(ROUTES_FILE), { recursive: true });
    const tmp = `${ROUTES_FILE}.tmp`;
    await writeFile(tmp, JSON.stringify(routes, null, 2));
    await rename(tmp, ROUTES_FILE);
    return result;
  });
  writeChain = run.catch(() => {});
  return run;
}

const isPoint = (p) => Array.isArray(p) && p.length === 2 && p.every((n) => Number.isFinite(n) && Math.abs(n) < 1e6);

function validateRoute(body) {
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
  return null;
}

function toRoute(id, body) {
  const route = { id, name: body.name.trim(), color: body.color, points: body.points, updatedAt: Date.now() };
  if (body.followRoads) route.followRoads = true;
  if (body.followRoads && body.legs) route.legs = body.legs;
  if (body.restStops?.length) route.restStops = body.restStops.map((s) => ({ name: s.name.trim(), point: s.point }));
  return route;
}

// Route list without leg geometry; clients fetch a single route for that.
const summary = ({ legs, ...rest }) => rest;

// Read-only event routes shipped in presets/<id>.json. Loaded once; an invalid file stops startup.
async function loadPresets() {
  const presets = new Map();
  for (const file of (await readdir(PRESETS_DIR)).filter((f) => f.endsWith('.json')).sort()) {
    const id = file.slice(0, -'.json'.length);
    if (!/^[a-z0-9-]{1,64}$/.test(id)) throw new Error(`preset file name must be [a-z0-9-]: ${file}`);
    const body = JSON.parse(await readFile(join(PRESETS_DIR, file), 'utf8'));
    const error = validateRoute(body);
    if (error) throw new Error(`invalid preset ${file}: ${error}`);
    presets.set(id, { ...body, id, preset: true, updatedAt: 0 });
  }
  return presets;
}
const PRESETS = await loadPresets();

// ---------- http ----------

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

async function handleApi(req, res, path) {
  if (path === '/api/routes' && req.method === 'GET') {
    return send(res, 200, [...PRESETS.values(), ...Object.values(await loadRoutes())].map(summary));
  }
  if (path === '/api/routes' && req.method === 'POST') {
    const body = await readBody(req);
    const error = validateRoute(body);
    if (error) return send(res, 400, { error });
    const route = toRoute(randomUUID(), body);
    await mutateRoutes((routes) => { routes[route.id] = route; });
    return send(res, 201, route);
  }
  const m = path.match(/^\/api\/routes\/([a-z0-9-]{1,64})$/);
  if (m) {
    const id = m[1];
    if (PRESETS.has(id)) {
      return req.method === 'GET'
        ? send(res, 200, PRESETS.get(id))
        : send(res, 403, { error: 'event presets are read-only; save a copy instead' });
    }
    if (req.method === 'GET') {
      const route = (await loadRoutes())[id];
      return route ? send(res, 200, route) : send(res, 404, { error: 'not found' });
    }
    if (req.method === 'PUT') {
      const body = await readBody(req);
      const error = validateRoute(body);
      if (error) return send(res, 400, { error });
      const route = await mutateRoutes((routes) => {
        if (!routes[id]) return null;
        routes[id] = toRoute(id, body);
        return routes[id];
      });
      return route ? send(res, 200, route) : send(res, 404, { error: 'not found' });
    }
    if (req.method === 'DELETE') {
      const existed = await mutateRoutes((routes) => {
        const had = id in routes;
        delete routes[id];
        return had;
      });
      return existed ? send(res, 204, '') : send(res, 404, { error: 'not found' });
    }
  }
  return send(res, 404, { error: 'unknown endpoint' });
}

async function handleMapData(res, path) {
  let rel = null;
  let m = path.match(/^\/tiles\/(\w+)\/(\d{1,2})\/(\d{1,4})\/(\d{1,4})\.png$/);
  if (m && SOURCES.has(m[1])) rel = `${m[1]}/${m[2]}/${m[3]}/${m[4]}.png`;
  m = path.match(/^\/meta\/(\w+)\/([\w.]+)$/);
  if (m && SOURCES.has(m[1]) && META_FILES.has(m[2])) rel = `metadata/${m[1]}/${m[2]}`;
  if (!rel) return send(res, 404, { error: 'not found' });

  const buf = await cachedUpstream(rel);
  if (!buf) return send(res, 404, { error: 'not found upstream' });
  send(res, 200, buf, MIME[extname(rel)], { 'Cache-Control': 'public, max-age=604800, immutable' });
}

function serveStatic(res, path) {
  for (const [prefix, dir] of STATIC_MOUNTS) {
    if (!path.startsWith(prefix)) continue;
    const rel = path.slice(prefix.length) || 'index.html';
    const file = normalize(join(dir, rel));
    if (!file.startsWith(dir + sep)) return send(res, 403, { error: 'forbidden' });
    const stream = createReadStream(file);
    stream.on('open', () => {
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      stream.pipe(res);
    });
    stream.on('error', () => send(res, 404, { error: 'not found' }));
    return;
  }
  send(res, 404, { error: 'not found' });
}

const server = createServer(async (req, res) => {
  let path = req.url;
  try {
    path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (path.startsWith('/api/')) return await handleApi(req, res, path);
    if (path.startsWith('/tiles/') || path.startsWith('/meta/')) return await handleMapData(res, path);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' });
    serveStatic(res, path);
  } catch (err) {
    console.error(req.method, path, err.message);
    if (!res.headersSent) send(res, err.status || (err instanceof URIError ? 400 : 502), { error: err.message });
    else res.destroy();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`ETS2 Navigator on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`Stream overlay: open the map, set it up, then use "Copy overlay URL" as an OBS Browser Source.`);
});
