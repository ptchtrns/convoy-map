// Cloudflare Worker for the hosted site. Static files (dist/, built by `npm run build:site`) are served
// by Workers static assets; this Worker only handles:
//   /api/*            saved routes in KV, scoped to the browser that created them
//   /tiles/*, /meta/* map data proxied from GitHub and cached at the edge
//
// Ownership: the browser keeps a random 256-bit token in localStorage and sends it as
// `Authorization: Bearer <hex>`. Only its SHA-256 is stored. Anyone may read a route by id (stream
// overlays need that), but only the owner can list, change or delete it. There are no accounts, so
// clearing browser storage loses edit access to that browser's routes.
//
// KV layout: `route:<id>` -> route JSON plus `owner`; `owner:<hash>` -> [{ id, name, color, updatedAt }].
import { MAX_BODY, ROUTE_PATH, mapDataPath, mimeFor, toRoute, upstreamBase, validateRoute } from '../lib/routes.mjs';

const MAX_ROUTES_PER_OWNER = 200;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (status, body, headers = {}) => new Response(status === 204 ? null : JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
});

export default {
  async fetch(request, env) {
    let path;
    try {
      path = decodeURIComponent(new URL(request.url).pathname);
    } catch {
      return json(400, { error: 'malformed URL' });
    }
    try {
      if (path.startsWith('/api/')) return await handleApi(request, env, path);
      if (path.startsWith('/tiles/') || path.startsWith('/meta/')) return await handleMapData(request, path);
      return await env.ASSETS.fetch(request);
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { error: err.message });
      console.error(request.method, path, err);
      return json(502, { error: 'upstream error' });
    }
  },
};

// ---------- map data ----------

async function handleMapData(request, path) {
  if (request.method !== 'GET' && request.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
  const rel = mapDataPath(path);
  if (!rel) throw new HttpError(404, 'not found');
  // The commit is pinned, so upstream files never change: cache them at the edge for a year.
  const upstream = await fetch(`${upstreamBase()}/${rel}`, { cf: { cacheEverything: true, cacheTtl: 31536000 } });
  if (upstream.status === 404) throw new HttpError(404, 'not found upstream');
  if (!upstream.ok) throw new Error(`upstream ${upstream.status} for ${rel}`);
  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    headers: { 'Content-Type': mimeFor(rel), 'Cache-Control': 'public, max-age=604800, immutable' },
  });
}

// ---------- routes ----------

async function presetIndex(env) {
  const res = await env.ASSETS.fetch(new Request('https://assets.invalid/presets/index.json'));
  if (!res.ok) throw new Error(`presets/index.json: ${res.status}`);
  return res.json();
}

async function ownerOf(request) {
  const m = (request.headers.get('Authorization') || '').match(/^Bearer ([0-9a-f]{64})$/);
  if (!m) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(m[1]));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function requireOwner(request, env) {
  const owner = await ownerOf(request);
  if (!owner) throw new HttpError(401, 'missing or malformed owner token');
  if (env.WRITE_LIMIT) {
    const { success } = await env.WRITE_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') || owner });
    if (!success) throw new HttpError(429, 'too many changes, try again in a minute');
  }
  return owner;
}

async function readBody(request) {
  if (Number(request.headers.get('Content-Length')) > MAX_BODY) throw new HttpError(413, 'body too large');
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, 'body too large');
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
  const error = validateRoute(body);
  if (error) throw new HttpError(400, error);
  return body;
}

const indexKey = (owner) => `owner:${owner}`;
const readIndex = async (env, owner) => (await env.ROUTES.get(indexKey(owner), 'json')) ?? [];
const writeIndex = (env, owner, list) => env.ROUTES.put(indexKey(owner), JSON.stringify(list));
const indexEntry = ({ id, name, color, updatedAt }) => ({ id, name, color, updatedAt });

async function storedRoute(env, id) {
  const route = await env.ROUTES.get(`route:${id}`, 'json');
  if (!route) throw new HttpError(404, 'not found');
  return route;
}

async function saveRoute(env, owner, route) {
  await env.ROUTES.put(`route:${route.id}`, JSON.stringify({ ...route, owner }));
  const list = (await readIndex(env, owner)).filter((r) => r.id !== route.id);
  await writeIndex(env, owner, [...list, indexEntry(route)]);
}

async function handleApi(request, env, path) {
  const { method } = request;
  if (path === '/api/routes') {
    if (method === 'GET') {
      const owner = await ownerOf(request);
      return json(200, [...await presetIndex(env), ...(owner ? await readIndex(env, owner) : [])]);
    }
    if (method === 'POST') {
      const owner = await requireOwner(request, env);
      const body = await readBody(request);
      if ((await readIndex(env, owner)).length >= MAX_ROUTES_PER_OWNER) {
        throw new HttpError(409, `at most ${MAX_ROUTES_PER_OWNER} routes per browser; delete some first`);
      }
      const route = toRoute(crypto.randomUUID(), body);
      await saveRoute(env, owner, route);
      return json(201, route);
    }
    throw new HttpError(405, 'method not allowed');
  }

  const m = path.match(ROUTE_PATH);
  if (!m) throw new HttpError(404, 'unknown endpoint');
  const id = m[1];
  if ((await presetIndex(env)).some((p) => p.id === id)) {
    if (method !== 'GET') throw new HttpError(403, 'event presets are read-only; save a copy instead');
    return env.ASSETS.fetch(new Request(`https://assets.invalid/presets/${id}.json`));
  }
  if (method === 'GET') {
    const { owner, ...route } = await storedRoute(env, id);
    return json(200, route);
  }
  if (method !== 'PUT' && method !== 'DELETE') throw new HttpError(405, 'method not allowed');
  const owner = await requireOwner(request, env);
  if ((await storedRoute(env, id)).owner !== owner) throw new HttpError(403, 'this route belongs to another browser; save a copy instead');
  if (method === 'PUT') {
    const route = toRoute(id, await readBody(request));
    await saveRoute(env, owner, route);
    return json(200, route);
  }
  await env.ROUTES.delete(`route:${id}`);
  await writeIndex(env, owner, (await readIndex(env, owner)).filter((r) => r.id !== id));
  return json(204, null);
}
