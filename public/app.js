/* global L */
const params = new URLSearchParams(location.search);
const OVERLAY = params.get('overlay') === '1';
const TRACKER = 'https://tracker.ets2map.com/v3';
const SOURCES = ['TMP', 'Europe', 'TMP_Promods', 'Europe_Promods'];
const TILE = 512;
const NATIVE_MAX_ZOOM = 8;
const MAX_ZOOM = 10;
const LABEL_MIN_ZOOM = 3;
const PLAYER_POLL_MS = 3000;
const ROUTE_POLL_MS = 10000;
const DEFAULT_COLOR = '#ffb000';
// ETS2 compresses the world 1:19 outside cities; in-game GPS and job distances use that scale.
const MAP_SCALE = 19;

const $ = (id) => document.getElementById(id);
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Random per-browser secret proving which saved routes this browser may change (see worker/index.mjs).
function ownerToken() {
  let token = localStorage.getItem('owner-token');
  if (!/^[0-9a-f]{64}$/.test(token ?? '')) {
    token = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem('owner-token', token);
  }
  return token;
}

async function fetchJson(url, options = {}) {
  const headers = { ...options.headers };
  if (url.startsWith('/api/')) headers.Authorization = `Bearer ${ownerToken()}`;
  const res = await fetch(url, { ...options, headers });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `${res.status} ${res.statusText}`);
  }
  return res.status === 204 ? null : res.json();
}

// ---------- map & coordinates ----------

const WORLD = L.latLngBounds([-TILE, 0], [0, TILE]);
let info = null; // TileMapInfo.json of the current source: game-coordinate extent of the tile pyramid
let source = SOURCES.includes(params.get('tiles')) ? params.get('tiles') : (localStorage.getItem('tiles') || 'TMP');
let tileLayer = null;
let cities = [];

// Game coordinates are [x, z] in metres (x east, z south); the tile pyramid spans `info` at zoom 0 = 512 units.
const toLatLng = ([x, y]) => L.latLng(
  (info.y1 - y) * TILE / (info.y2 - info.y1),
  (x - info.x1) * TILE / (info.x2 - info.x1),
);
const toGame = (ll) => [
  Math.round(ll.lng * (info.x2 - info.x1) / TILE + info.x1),
  Math.round(info.y1 - ll.lat * (info.y2 - info.y1) / TILE),
];
const onMap = ([x, y]) => x >= info.x1 && x <= info.x2 && y >= info.y1 && y <= info.y2;

const map = L.map('map', {
  crs: L.CRS.Simple,
  minZoom: 0,
  maxZoom: MAX_ZOOM,
  zoomSnap: 0.25,
  zoomDelta: 0.5,
  wheelPxPerZoomLevel: 120,
  maxBounds: WORLD.pad(0.1),
  maxBoundsViscosity: 0.8,
  zoomControl: false,
  attributionControl: !OVERLAY,
});
if (!OVERLAY) {
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  map.attributionControl.setPrefix(false).addAttribution(
    'Map © SCS Software · tiles: <a href="https://github.com/nulijiazaizhong/ETS2-map-toolkit" target="_blank" rel="noreferrer">ETS2-map-toolkit</a>'
    + ' / <a href="https://github.com/dariowouters/ts-map" target="_blank" rel="noreferrer">TsMap</a>'
    + ' · live: <a href="https://ets2map.com" target="_blank" rel="noreferrer">ets2map.com</a> · Leaflet',
  );
}

// Country background: the game's own map image (grey levels: 0 outside the game world, ~53 land,
// ~60-110 country borders, ~156 sea), recoloured to the dark theme. Kept below the transparent road tiles.
// Transparent stream overlays skip it so it doesn't cover the game.
const SHOW_BACKGROUND = !OVERLAY || params.get('bg') === 'dark';
const BACKGROUND_RAMP = [
  [0, [26, 29, 34]], [53, [59, 67, 80]], [75, [150, 162, 180]],
  [110, [150, 162, 180]], [156, [22, 39, 58]], [255, [22, 39, 58]],
];
map.createPane('background').style.zIndex = 150;
let backgroundLayer = null;
let backgroundUrl = null;

function backgroundLut() {
  const lut = new Uint8ClampedArray(256 * 3);
  for (let v = 0; v < 256; v++) {
    const hi = BACKGROUND_RAMP.findIndex(([stop]) => stop >= v);
    const [v1, c1] = BACKGROUND_RAMP[hi];
    const [v0, c0] = BACKGROUND_RAMP[Math.max(0, hi - 1)];
    const t = v1 === v0 ? 0 : (v - v0) / (v1 - v0);
    for (let ch = 0; ch < 3; ch++) lut[v * 3 + ch] = c0[ch] + (c1[ch] - c0[ch]) * t;
  }
  return lut;
}

async function loadBackground(src) {
  const [meta, img] = await Promise.all([
    fetchJson(`/meta/${src}/Background.json`),
    new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('background image failed to load'));
      image.src = `/meta/${src}/Background.png`;
    }),
  ]);
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const px = pixels.data;
  const lut = backgroundLut();
  for (let i = 0; i < px.length; i += 4) {
    const o = px[i] * 3;
    px[i] = lut[o];
    px[i + 1] = lut[o + 1];
    px[i + 2] = lut[o + 2];
  }
  ctx.putImageData(pixels, 0, 0);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  return { url: URL.createObjectURL(blob), bounds: meta.bounds };
}

function setBackground(bg) {
  backgroundLayer?.remove();
  if (backgroundUrl) URL.revokeObjectURL(backgroundUrl);
  backgroundUrl = bg?.url ?? null;
  backgroundLayer = bg
    ? L.imageOverlay(bg.url, bg.bounds, { pane: 'background', interactive: false }).addTo(map)
    : null;
}

const cityLayer = L.layerGroup();
const routeLayer = L.layerGroup().addTo(map);
let showLabels = OVERLAY ? params.get('labels') !== '0' : true;

function updateCityLabelVisibility() {
  const visible = showLabels && map.getZoom() >= LABEL_MIN_ZOOM;
  if (visible && !map.hasLayer(cityLayer)) cityLayer.addTo(map);
  if (!visible && map.hasLayer(cityLayer)) cityLayer.remove();
  if (!OVERLAY) $('zoom-level').textContent = String(+map.getZoom().toFixed(2));
}
map.on('zoomend', updateCityLabelVisibility);

function buildCities() {
  cityLayer.clearLayers();
  for (const c of cities) {
    L.marker(toLatLng(c.pos), {
      icon: L.divIcon({ className: 'city-label', html: `<span>${escapeHtml(c.label)}</span>`, iconSize: [0, 0] }),
      interactive: false,
      keyboard: false,
    }).addTo(cityLayer);
  }
  if (!OVERLAY) {
    $('city-list').replaceChildren(...cities.map((c) => new Option(c.label)));
  }
}

async function setSource(next) {
  const view = info ? { center: toGame(map.getCenter()), zoom: map.getZoom() } : null;
  const [nextInfo, rawCities, background] = await Promise.all([
    fetchJson(`/meta/${next}/TileMapInfo.json`),
    fetchJson(`/meta/${next}/Cities.json`),
    SHOW_BACKGROUND
      ? loadBackground(next).catch((err) => { console.warn('No country background:', err.message); return null; })
      : null,
  ]);
  info = nextInfo;
  source = next;
  cities = rawCities
    .map((c) => ({ label: c.LocalizedNames?.en_gb || c.Name, pos: [c.NodeX ?? c.CenterX, c.NodeY ?? c.CenterY] }))
    .sort((a, b) => a.label.localeCompare(b.label));

  tileLayer?.remove();
  tileLayer = L.tileLayer(`/tiles/${source}/{z}/{x}/{y}.png`, {
    tileSize: TILE,
    bounds: WORLD,
    minZoom: 0,
    maxZoom: MAX_ZOOM,
    maxNativeZoom: NATIVE_MAX_ZOOM,
    noWrap: true,
    keepBuffer: 3,
  }).addTo(map);
  setBackground(background);

  buildCities();
  renderRoute();
  if (lastPlayer) updatePlayer(lastPlayer);
  if (view) map.setView(toLatLng(view.center), view.zoom, { animate: false });
}

// ---------- routes ----------

let roadsAvailable = false; // roadgraph/europe.bin exists on the server
let routes = []; // summaries from GET /api/routes (no leg geometry)
let active = blankRoute();
let dirty = false;
let editing = false;
let saving = false;

function blankRoute() {
  return { id: null, name: 'New route', color: DEFAULT_COLOR, points: [], followRoads: roadsAvailable };
}

// ---------- road following ----------
// Each leg (waypoint i -> i+1) gets road geometry from the road-graph worker. Results are cached by the
// leg's endpoints, so moving one waypoint only re-routes the two legs touching it.

let roadWorker = null;
let roadRequestId = 0;
const roadRequests = new Map();
const legCache = new Map(); // "x,y>x,y" -> { points } | { failed: true } | { pending: true }

const legKey = (a, b) => `${a[0]},${a[1]}>${b[0]},${b[1]}`;
let legWaiters = []; // resolved once no leg of the active route is still being routed

function legCounts() {
  let pending = 0;
  let failed = 0;
  if (active.followRoads) {
    for (let i = 0; i < active.points.length - 1; i++) {
      const c = legCache.get(legKey(active.points[i], active.points[i + 1]));
      if (!c || c.pending) pending++;
      else if (c.failed) failed++;
    }
  }
  return { pending: roadsAvailable ? pending : 0, failed };
}

function legsSettled() {
  return legCounts().pending ? new Promise((resolve) => legWaiters.push(resolve)) : Promise.resolve();
}

function requestLeg(a, b) {
  if (!roadWorker) {
    roadWorker = new Worker('/road-worker.js', { type: 'module' });
    roadWorker.onmessage = ({ data }) => {
      roadRequests.get(data.id)?.(data);
      roadRequests.delete(data.id);
    };
  }
  const id = ++roadRequestId;
  const key = legKey(a, b);
  legCache.set(key, { pending: true });
  roadRequests.set(id, (data) => {
    if (data.error) setRoadStatus(`Road routing failed: ${data.error}`);
    legCache.set(key, data.points ? { points: data.points } : { failed: true });
    refreshLegs();
  });
  roadWorker.postMessage({ id, from: a, to: b });
}

// Rebuild active.legs from the cache, requesting any missing legs.
function refreshLegs() {
  if (!active.followRoads) {
    delete active.legs;
    renderRoute();
    return;
  }
  const legs = [];
  for (let i = 0; i < active.points.length - 1; i++) {
    const a = active.points[i];
    const b = active.points[i + 1];
    const cached = legCache.get(legKey(a, b));
    if (!cached && !OVERLAY && roadsAvailable) requestLeg(a, b);
    legs.push(cached?.points ?? null);
  }
  active.legs = legs;
  renderRoute();
  if (!legCounts().pending) {
    legWaiters.forEach((resolve) => resolve());
    legWaiters = [];
  }
}

function seedLegCache(route) {
  route.legs?.forEach((leg, i) => {
    if (leg) legCache.set(legKey(route.points[i], route.points[i + 1]), { points: leg });
  });
}

function legStatus() {
  const { pending, failed } = legCounts();
  if (pending) return ` · finding roads for ${pending} leg${pending > 1 ? 's' : ''}…`;
  if (failed) return ` · ${failed} leg${failed > 1 ? 's' : ''} not near a road (drawn straight)`;
  return '';
}

function setRoadStatus(text) {
  if (!OVERLAY) $('road-status').textContent = text;
}

// Polyline of each leg in game coordinates: road geometry when known, otherwise a straight segment.
function legLines() {
  const lines = [];
  for (let i = 0; i < active.points.length - 1; i++) {
    const road = active.followRoads ? active.legs?.[i] : null;
    lines.push(road ? [active.points[i], ...road, active.points[i + 1]] : [active.points[i], active.points[i + 1]]);
  }
  return lines;
}

function routeLengthKm(lines) {
  let m = 0;
  for (const line of lines) {
    for (let i = 1; i < line.length; i++) m += Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]);
  }
  return m * MAP_SCALE / 1000;
}

function markDirty() {
  dirty = true;
  refreshLegs();
}

// 'start' / 'finish' for the first and last waypoint of a route with at least two points.
function endpointKind(i) {
  if (active.points.length < 2) return null;
  return i === 0 ? 'start' : i === active.points.length - 1 ? 'finish' : null;
}

function waypointIcon(i, color) {
  const kind = endpointKind(i);
  const label = endpointLabel(i);
  const text = label ? `<span>${escapeHtml(label)}</span>` : '';
  const size = kind ? 26 : 20;
  return L.divIcon({
    className: '',
    html: `<div class="waypoint ${kind ?? ''}" style="--c:${color}">${kind ? '' : i + 1}${text}</div>`,
    iconSize: [size, size],
  });
}

function nearestCity(pt) {
  let best = null;
  let bestDist = Infinity;
  for (const c of cities) {
    const d = (c.pos[0] - pt[0]) ** 2 + (c.pos[1] - pt[1]) ** 2;
    if (d < bestDist) { bestDist = d; best = c; }
  }
  return best?.label;
}

// "Start: Algeciras" / "Finish: Honningsvåg" next to the first and last waypoint.
function endpointLabel(i) {
  const kind = endpointKind(i);
  const city = showLabels && kind && nearestCity(active.points[i]);
  return city ? `${kind === 'start' ? 'Start' : 'Finish'}: ${city}` : null;
}

// Insert a waypoint into the leg whose drawn line is closest to the click.
function insertPoint(latlng, lines) {
  const p = map.latLngToLayerPoint(latlng);
  let best = 0;
  let bestDist = Infinity;
  lines.forEach((line, leg) => {
    const pts = line.map((g) => map.latLngToLayerPoint(toLatLng(g)));
    for (let i = 0; i < pts.length - 1; i++) {
      const d = L.LineUtil.pointToSegmentDistance(p, pts[i], pts[i + 1]);
      if (d < bestDist) { bestDist = d; best = leg; }
    }
  });
  active.points.splice(best + 1, 0, toGame(latlng));
  markDirty();
}

function renderRoute() {
  routeLayer.clearLayers();
  if (!info) return;
  const lines = legLines();
  const latlngs = lines.map((line) => line.map(toLatLng));
  if (latlngs.length) {
    L.polyline(latlngs, { color: '#000', weight: 9, opacity: 0.45, interactive: false }).addTo(routeLayer);
    const line = L.polyline(latlngs, {
      color: active.color, weight: 5, opacity: 0.95, interactive: editing, bubblingMouseEvents: false,
    }).addTo(routeLayer);
    if (editing) line.on('click', (e) => insertPoint(e.latlng, lines));
  }

  active.points.forEach((pt, i) => {
    const isEnd = i === 0 || i === active.points.length - 1;
    if (!editing && !isEnd) return;
    const marker = L.marker(toLatLng(pt), {
      icon: waypointIcon(i, active.color), draggable: editing, interactive: editing, keyboard: false,
    }).addTo(routeLayer);
    if (!editing) return;
    marker.on('drag', (e) => {
      // live preview: straight lines to the dragged point until it is dropped and re-routed
      active.points[i] = toGame(e.target.getLatLng());
      const preview = legLines().map((l, leg) => (leg === i - 1 || leg === i ? [l[0], l.at(-1)] : l).map(toLatLng));
      routeLayer.eachLayer((l) => { if (l instanceof L.Polyline) l.setLatLngs(preview); });
    });
    marker.on('dragend', markDirty);
    marker.on('contextmenu', () => {
      active.points.splice(i, 1);
      markDirty();
    });
  });

  for (const stop of active.restStops ?? []) {
    L.marker(toLatLng(stop.point), {
      icon: L.divIcon({
        className: 'rest-stop',
        html: `<div><b>P</b>${showLabels ? `<span>${escapeHtml(stop.name)}</span>` : ''}</div>`,
        iconSize: [0, 0],
      }),
      interactive: false, keyboard: false, zIndexOffset: 500,
    }).addTo(routeLayer);
  }

  if (!OVERLAY) {
    const km = routeLengthKm(lines);
    const kind = active.followRoads && active.points.length > 1 ? 'by road' : 'straight-line';
    const stops = active.restStops?.length ? ` · ${active.restStops.length} rest stops` : '';
    $('route-info').textContent = `${active.points.length} waypoints${stops} · ≈${Math.round(km)} km ${kind} (in-game scale)`
      + legStatus()
      + (active.preset ? ' · event preset: Save makes your own copy' : '')
      + (active.id && !active.preset && !isMine(active) ? ' · shared route: Save makes your own copy' : '')
      + (dirty ? ' · unsaved changes' : '');
    $('route-save').disabled = !dirty || saving;
    $('route-delete').disabled = !isMine(active);
    $('route-roads').checked = !!active.followRoads;
  }
}

function routeOptionGroups() {
  const group = (label, list) => {
    const el = document.createElement('optgroup');
    el.label = label;
    el.append(...list.sort((a, b) => a.name.localeCompare(b.name)).map((r) => new Option(r.name, r.id)));
    return el;
  };
  return [
    group('Event presets', routes.filter((r) => r.preset)),
    group('My routes', routes.filter((r) => !r.preset)),
  ];
}

function syncRouteForm() {
  $('route-name').value = active.name;
  $('route-color').value = active.color;
  const select = $('route-select');
  const options = routeOptionGroups();
  if (!active.id) options.unshift(new Option('— new route —', ''));
  else if (!routes.some((r) => r.id === active.id)) options.unshift(new Option(`${active.name} (shared)`, active.id));
  select.replaceChildren(...options);
  select.value = active.id || '';
  refreshLegs();
}

function confirmDiscard() {
  return !dirty || confirm('Discard unsaved changes to this route?');
}

let loadedName = ''; // name of the route as loaded, so an unrenamed copy gets "(copy)"

function loadRoute(route, fit) {
  active = structuredClone(route);
  loadedName = route.name;
  dirty = false;
  seedLegCache(active);
  if (!OVERLAY) syncRouteForm(); else refreshLegs();
  if (fit && active.points.length) {
    map.fitBounds(L.latLngBounds(active.points.map(toLatLng)), { padding: [40, 40], maxZoom: 7 });
  }
}

const routeSummary = ({ legs, ...summary }) => summary;
// Routes listed by the server without being presets are this browser's own and can be changed in place.
const isMine = (route) => !!route.id && !route.preset && routes.some((r) => r.id === route.id);

async function saveRoute() {
  if (saving) return;
  saving = true;
  try {
    await legsSettled(); // don't store legs that are still being routed as straight lines
    await saveActiveRoute();
  } finally {
    saving = false;
    renderRoute();
  }
}

async function saveActiveRoute() {
  let name = active.name.trim() || 'Untitled route';
  const mine = isMine(active);
  if (!mine && active.id && name === loadedName) name = `${name} (copy)`;
  const body = { name, color: active.color, points: active.points, followRoads: !!active.followRoads };
  if (active.followRoads) body.legs = active.legs;
  if (active.restStops?.length) body.restStops = active.restStops;
  const init = { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  // Presets and routes shared by other browsers are read-only, so saving one creates a new route.
  const saved = mine
    ? await fetchJson(`/api/routes/${active.id}`, { method: 'PUT', ...init })
    : await fetchJson('/api/routes', { method: 'POST', ...init });
  routes = routes.filter((r) => r.id !== saved.id).concat(routeSummary(saved));
  loadRoute(saved, false);
}

async function deleteRoute() {
  if (!isMine(active) || !confirm(`Delete route "${active.name}"? This cannot be undone.`)) return;
  await fetchJson(`/api/routes/${active.id}`, { method: 'DELETE' });
  routes = routes.filter((r) => r.id !== active.id);
  loadRoute(blankRoute(), false);
}

function setEditing(on) {
  editing = on;
  $('route-edit').classList.toggle('on', on);
  map.getContainer().style.cursor = on ? 'crosshair' : '';
  renderRoute();
}

map.on('click', (e) => {
  if (!editing) return;
  active.points.push(toGame(e.latlng));
  markDirty();
});

// ---------- TruckersMP live location (via ets2map.com tracker) ----------

let trackQuery = null;
let trackTimer = null;
let lastPlayer = null;
let playerMarker = null;
let follow = OVERLAY ? params.get('follow') !== '0' : true;

function setTmpStatus(text) {
  if (!OVERLAY) $('tmp-status').textContent = text;
}

function updatePlayer(p) {
  lastPlayer = p;
  const pos = [p.X, p.Y];
  if (!onMap(pos)) {
    playerMarker?.remove();
    playerMarker = null;
    setTmpStatus(`${p.Name} is outside the map area (loading, ferry or a special area)`);
    return;
  }
  const latlng = toLatLng(pos);
  if (!playerMarker) {
    playerMarker = L.marker(latlng, {
      icon: L.divIcon({
        className: 'player',
        html: '<svg class="arrow" viewBox="0 0 24 24"><path d="M12 2 20 21 12 16 4 21Z" fill="#3fb6ff" stroke="#fff" stroke-width="1.5"/></svg><div class="name"></div>',
        iconSize: [28, 28],
      }),
      interactive: false,
      keyboard: false,
      zIndexOffset: 1000,
    }).addTo(map);
  }
  playerMarker.setLatLng(latlng);
  const el = playerMarker.getElement();
  // Tracker heading: travel direction in game coords is (-sin h, -cos h), i.e. an up-pointing arrow rotated by -h.
  el.querySelector('.arrow').style.transform = `rotate(${-p.Heading}rad)`;
  el.querySelector('.name').textContent = p.Name;
  if (follow) map.panTo(latlng, { animate: true, duration: 1 });
  setTmpStatus(`${p.Name} (ID ${p.MpId}) · X ${p.X} · Y ${p.Y} · last seen ${new Date(p.Time * 1000).toLocaleTimeString()}`);
}

function pickPlayer(list, query) {
  const q = query.trim();
  if (/^\d+$/.test(q)) return list.find((p) => String(p.MpId) === q);
  const exact = list.find((p) => p.Name.toLowerCase() === q.toLowerCase());
  return exact || (list.length === 1 ? list[0] : undefined);
}

async function pollPlayer() {
  const query = trackQuery;
  try {
    const data = await fetchJson(`${TRACKER}/playersearch?string=${encodeURIComponent(query)}`);
    if (query !== trackQuery) return;
    const p = pickPlayer(data.Data || [], query);
    if (p) updatePlayer(p);
    else {
      playerMarker?.remove();
      playerMarker = null;
      lastPlayer = null;
      setTmpStatus(`"${query}" is not online on TruckersMP right now`);
    }
  } catch (err) {
    if (query === trackQuery) setTmpStatus(`Tracker unreachable (${err.message}), retrying…`);
  } finally {
    if (query === trackQuery) trackTimer = setTimeout(pollPlayer, PLAYER_POLL_MS);
  }
}

function startTracking(query) {
  stopTracking();
  trackQuery = query.trim();
  if (!trackQuery) return;
  if (!OVERLAY) {
    localStorage.setItem('tmpQuery', trackQuery);
    $('tmp-track').classList.add('on');
    $('tmp-track').textContent = 'Stop';
    setTmpStatus('Searching…');
  }
  pollPlayer();
}

function stopTracking() {
  clearTimeout(trackTimer);
  trackQuery = null;
  lastPlayer = null;
  playerMarker?.remove();
  playerMarker = null;
  if (!OVERLAY) {
    $('tmp-track').classList.remove('on');
    $('tmp-track').textContent = 'Track';
    setTmpStatus('Not tracking');
  }
}

// ---------- overlay URL ----------

function overlayUrl() {
  const u = new URL('/', location.origin);
  u.searchParams.set('overlay', '1');
  u.searchParams.set('tiles', source);
  u.searchParams.set('zoom', String(+map.getZoom().toFixed(2)));
  if (active.id) u.searchParams.set('route', active.id);
  if (trackQuery) {
    u.searchParams.set('tmp', trackQuery);
    u.searchParams.set('follow', follow ? '1' : '0');
  }
  if (!trackQuery || !follow) {
    const [x, y] = toGame(map.getCenter());
    u.searchParams.set('x', x);
    u.searchParams.set('y', y);
  }
  u.searchParams.set('bg', $('ov-bg').value);
  u.searchParams.set('shape', $('ov-shape').value);
  u.searchParams.set('labels', showLabels ? '1' : '0');
  return u.toString();
}

// ---------- wiring ----------

function wireUi() {
  $('menu-toggle').addEventListener('click', () => {
    const open = document.body.classList.toggle('menu-open');
    $('menu-toggle').setAttribute('aria-expanded', String(open));
  });

  $('tiles').value = source;
  $('tiles').addEventListener('change', async (e) => {
    try {
      await setSource(e.target.value);
      localStorage.setItem('tiles', source);
    } catch (err) {
      alert(`Could not load map data: ${err.message}`);
      e.target.value = source;
    }
  });

  for (const btn of document.querySelectorAll('#zoom-presets button')) {
    btn.addEventListener('click', () => map.setZoom(Number(btn.dataset.zoom)));
  }

  $('labels').addEventListener('change', (e) => {
    showLabels = e.target.checked;
    updateCityLabelVisibility();
    renderRoute();
  });

  const findCity = () => cities.find((c) => c.label.toLowerCase() === $('city-search').value.trim().toLowerCase());
  $('city-search').addEventListener('change', () => {
    const c = findCity();
    if (c) map.setView(toLatLng(c.pos), Math.max(map.getZoom(), 6));
  });

  $('route-select').addEventListener('change', (e) => {
    if (!confirmDiscard()) { e.target.value = active.id || ''; return; }
    const id = e.target.value;
    if (!id) { loadRoute(blankRoute(), false); return; }
    fetchJson(`/api/routes/${id}`)
      .then((route) => loadRoute(route, true))
      .catch((err) => alert(`Could not load route: ${err.message}`));
  });
  $('route-new').addEventListener('click', () => {
    if (!confirmDiscard()) return;
    loadRoute(blankRoute(), false);
    setEditing(true);
  });
  $('route-name').addEventListener('input', (e) => { active.name = e.target.value; markDirty(); });
  $('route-color').addEventListener('input', (e) => { active.color = e.target.value; markDirty(); });
  $('route-edit').addEventListener('click', () => setEditing(!editing));
  $('route-roads').addEventListener('change', (e) => {
    active.followRoads = e.target.checked;
    markDirty();
  });
  $('route-add-city').addEventListener('click', () => {
    const c = findCity();
    if (!c) { alert('Pick a city in "Find city" first.'); return; }
    active.points.push(c.pos.map(Math.round));
    markDirty();
  });
  $('route-undo').addEventListener('click', () => {
    if (active.points.length) { active.points.pop(); markDirty(); }
  });
  $('route-save').addEventListener('click', () => saveRoute().catch((err) => alert(`Save failed: ${err.message}`)));
  $('route-delete').addEventListener('click', () => deleteRoute().catch((err) => alert(`Delete failed: ${err.message}`)));

  $('tmp-query').value = localStorage.getItem('tmpQuery') || '';
  $('tmp-track').addEventListener('click', () => (trackQuery ? stopTracking() : startTracking($('tmp-query').value)));
  $('tmp-query').addEventListener('keydown', (e) => { if (e.key === 'Enter') startTracking(e.target.value); });
  $('tmp-follow').addEventListener('change', (e) => {
    follow = e.target.checked;
    if (follow && playerMarker) map.panTo(playerMarker.getLatLng());
  });
  map.on('dragstart', () => {
    if (follow && trackQuery) { follow = false; $('tmp-follow').checked = false; }
  });

  $('ov-copy').addEventListener('click', async () => {
    if (dirty) alert('This route has unsaved changes. The overlay shows the last saved version — click Save.');
    const url = overlayUrl();
    $('ov-url').value = url;
    $('ov-url').select();
    try { await navigator.clipboard.writeText(url); } catch { /* text stays selected for manual copy */ }
  });

  window.addEventListener('beforeunload', (e) => { if (dirty) e.preventDefault(); });
}

async function pollOverlayRoute(id, fit = false) {
  try {
    const route = await fetchJson(`/api/routes/${id}`);
    if (route.updatedAt !== active.updatedAt) loadRoute(route, fit);
    fit = false;
  } catch { /* keep showing the last version */ }
  setTimeout(() => pollOverlayRoute(id, fit), ROUTE_POLL_MS);
}

// ---------- start dialog ----------

// Shown on a bare visit: pick route, map data and player, then open the map or a stream overlay.
function startDialogUrl() {
  const u = new URL('/', location.origin);
  u.searchParams.set('overlay', '1');
  u.searchParams.set('tiles', $('start-tiles').value);
  if ($('start-route').value) u.searchParams.set('route', $('start-route').value);
  const player = $('start-tmp').value.trim();
  if (player) {
    u.searchParams.set('tmp', player);
    u.searchParams.set('follow', '1');
    u.searchParams.set('zoom', '7');
  }
  u.searchParams.set('bg', $('start-bg').value);
  u.searchParams.set('shape', $('start-shape').value);
  u.searchParams.set('labels', '1');
  return u.toString();
}

// Apply the dialog's choices to the map through the same controls the side menu uses.
function openMapFromDialog() {
  const change = (id, value) => {
    $(id).value = value;
    $(id).dispatchEvent(new Event('change'));
  };
  if ($('start-tiles').value !== source) change('tiles', $('start-tiles').value);
  if ($('start-route').value !== (active.id || '')) change('route-select', $('start-route').value);
  const player = $('start-tmp').value.trim();
  if (player && player !== trackQuery) {
    $('tmp-query').value = player;
    map.setZoom(7); // follow keeps the player centred at city level
    startTracking(player);
  }
}

function showStartDialog() {
  const dialog = $('start');
  const refresh = () => { $('start-url').value = startDialogUrl(); };
  $('start-tiles').replaceChildren(...[...$('tiles').options].map((o) => new Option(o.text, o.value)));
  $('start-tiles').value = source;
  $('start-tmp').value = localStorage.getItem('tmpQuery') || '';
  for (const id of ['start-route', 'start-tiles', 'start-tmp', 'start-bg', 'start-shape']) {
    $(id).addEventListener('input', refresh);
  }
  $('start-map').addEventListener('click', () => {
    dialog.close();
    openMapFromDialog();
  });
  $('start-overlay').addEventListener('submit', (e) => {
    e.preventDefault();
    location.href = startDialogUrl();
  });
  $('start-copy').addEventListener('click', async () => {
    refresh();
    $('start-url').select();
    try { await navigator.clipboard.writeText($('start-url').value); } catch { /* text stays selected */ }
  });
  refresh();
  dialog.showModal();
  // called again once the route list has loaded
  return () => {
    $('start-route').replaceChildren(...routeOptionGroups());
    $('start-route').value = active.id || '';
    refresh();
  };
}

async function init() {
  const refreshStartDialog = !OVERLAY && !location.search ? showStartDialog() : null;
  if (OVERLAY) {
    document.body.classList.add('overlay', `bg-${params.get('bg') === 'dark' ? 'dark' : 'transparent'}`);
    if (params.get('shape') === 'circle') document.body.classList.add('shape-circle');
    map.invalidateSize();
  } else {
    wireUi();
  }

  await setSource(source);

  const zoom = Number(params.get('zoom'));
  const x = Number(params.get('x'));
  const y = Number(params.get('y'));
  if (params.has('x') && params.has('y') && Number.isFinite(x) && Number.isFinite(y)) {
    map.setView(toLatLng([x, y]), Number.isFinite(zoom) && params.has('zoom') ? zoom : 6);
  } else if (params.has('zoom') && Number.isFinite(zoom)) {
    map.setView(WORLD.getCenter(), zoom);
  } else {
    map.fitBounds(WORLD);
  }
  updateCityLabelVisibility();

  const routeId = params.get('route');
  if (OVERLAY) {
    // without a position or player to follow, show the whole route
    if (routeId) pollOverlayRoute(routeId, !params.has('x') && !params.get('tmp'));
    if (params.get('tmp')) startTracking(params.get('tmp'));
    return;
  }

  const [list, graphHead] = await Promise.all([
    fetchJson('/api/routes'),
    fetch('/roadgraph/europe.bin', { method: 'HEAD' }).catch(() => null),
  ]);
  routes = list;
  roadsAvailable = !!graphHead?.ok;
  $('route-roads').disabled = !roadsAvailable;
  setRoadStatus(roadsAvailable ? '' : 'Road data not built yet — see README "Follow roads". Routes are drawn straight.');
  active.followRoads = roadsAvailable;
  // a route shared by link may belong to another browser, so it is not necessarily in the list
  // Without one, open the event route.
  const initialId = routeId || routes.find((r) => r.preset)?.id;
  const initial = initialId ? await fetchJson(`/api/routes/${encodeURIComponent(initialId)}`).catch(() => null) : null;
  if (initial) loadRoute(initial, !params.has('x'));
  else syncRouteForm();
  refreshStartDialog?.();
}

init().catch((err) => {
  console.error(err);
  if (!OVERLAY) alert(`Failed to start: ${err.message}`);
});
