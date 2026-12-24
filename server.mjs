// ETS2 Navigator server: static files, cached map tiles/metadata, saved routes.
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { dirname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  MAP_DATA_REF as PINNED_MAP_DATA_REF, MAX_BODY, ROUTE_PATH, mapDataPath, mimeFor, summary, toPreset, toRoute,
  upstreamBase, validateRoute,
} from './lib/routes.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';

// Override the pinned map data commit with MAP_DATA_REF=main.
const MAP_DATA_REF = process.env.MAP_DATA_REF || PINNED_MAP_DATA_REF;
const UPSTREAM = upstreamBase(MAP_DATA_REF);

const CACHE_DIR = join(ROOT, 'cache', MAP_DATA_REF);
const ROUTES_FILE = join(ROOT, 'data', 'routes.json');
const PRESETS_DIR = join(ROOT, 'presets');
const STATIC_MOUNTS = [
  ['/vendor/leaflet/', join(ROOT, 'node_modules', 'leaflet', 'dist')],
  ['/vendor/flags/', join(ROOT, 'node_modules', 'flag-icons', 'flags', '4x3')],
  ['/roadgraph/', join(ROOT, 'roadgraph')], // built locally by `npm run build:roads`
  ['/', join(ROOT, 'public')],
];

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

// Read-only event routes shipped in presets/<id>.json. Loaded once; an invalid file stops startup.
async function loadPresets() {
  const presets = new Map();
  for (const file of (await readdir(PRESETS_DIR)).filter((f) => f.endsWith('.json')).sort()) {
    const id = file.slice(0, -'.json'.length);
    presets.set(id, toPreset(id, JSON.parse(await readFile(join(PRESETS_DIR, file), 'utf8'))));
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

// Single-user local server: every saved route is listed and editable. The Cloudflare Worker
// (worker/index.mjs) scopes routes to the browser that created them instead.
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
  const m = path.match(ROUTE_PATH);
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
  const rel = mapDataPath(path);
  if (!rel) return send(res, 404, { error: 'not found' });

  const buf = await cachedUpstream(rel);
  if (!buf) return send(res, 404, { error: 'not found upstream' });
  send(res, 200, buf, mimeFor(rel), { 'Cache-Control': 'public, max-age=604800, immutable' });
}

function serveStatic(res, path) {
  for (const [prefix, dir] of STATIC_MOUNTS) {
    if (!path.startsWith(prefix)) continue;
    const rel = path.slice(prefix.length) || 'index.html';
    const file = normalize(join(dir, rel));
    if (!file.startsWith(dir + sep)) return send(res, 403, { error: 'forbidden' });
    const stream = createReadStream(file);
    stream.on('open', () => {
      res.writeHead(200, { 'Content-Type': mimeFor(file), 'Cache-Control': 'no-cache' });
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
