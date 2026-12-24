// Status bar overlay for the stream: overall progress, next stop, next border. See README "Status bar".
import { EVENT } from './event.js';
import {
  RouteProgress, driveTime, hasStarted, loadProgress, previewDistance, storeProgress, toKm,
} from './progress.js';
import { findPlayer } from './tracker.js';

const params = new URLSearchParams(location.search);
const ROUTE = params.get('route') || EVENT.route;
const PLAYERS = params.get('tmp') ? [params.get('tmp')] : EVENT.crew.map((c) => c.tmp);
const PLAYER_POLL_MS = 5000;
const ROUTE_POLL_MS = 60000;
const FLAG_GAP = 28;

const $ = (id) => document.getElementById(id);
const countryName = new Intl.DisplayNames(['en'], { type: 'region' });
const km = (metres) => `${Math.round(toKm(metres)).toLocaleString('en')} km`;

let route = null;
let progress = null;
let at = null; // distance driven, or null while unknown
let cities = [];

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
}

function flag(code) {
  const img = new Image();
  img.className = 'flag';
  img.src = `/vendor/flags/${code}.svg`;
  img.alt = code.toUpperCase();
  return img;
}

function duration(seconds) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

// Small countries are only a few pixels apart, so push their flags aside until none overlap.
function spreadFlags() {
  const width = $('flags').clientWidth;
  const xs = progress.countries.map((c) => c.at / progress.total * width);
  for (let i = 1; i < xs.length; i++) xs[i] = Math.max(xs[i], xs[i - 1] + FLAG_GAP);
  for (let i = xs.length - 1, max = width; i >= 0; i--, max -= FLAG_GAP) xs[i] = Math.min(xs[i], max);
  [...$('flags').children].forEach((el, i) => { el.style.left = `${xs[i]}px`; });
}

function buildTrack() {
  const tick = (item, className, text = '') => {
    const el = document.createElement('i');
    el.className = className;
    el.textContent = text;
    el.style.left = `${item.at / progress.total * 100}%`;
    return el;
  };
  $('flags').replaceChildren(...progress.countries.map((c) => flag(c.code)));
  $('ticks').replaceChildren(
    ...progress.countries.slice(1).map((c) => tick(c, 'border')),
    ...progress.stops.map((s) => tick(s, 'stop', 'P')),
  );
  spreadFlags();
}

function nearestCity([x, y]) {
  let best = null;
  let bestDist = Infinity;
  for (const c of cities) {
    const d = Math.hypot((c.NodeX ?? c.CenterX) - x, (c.NodeY ?? c.CenterY) - y);
    if (d < bestDist) { bestDist = d; best = c; }
  }
  return best && (best.LocalizedNames?.en_gb || best.Name);
}

function render() {
  const { total, stops, countries } = progress;
  const driven = at ?? 0;
  const share = driven / total * 100;
  // never round up to 100 % before the finish
  $('percent').textContent = `${(Math.floor(share * 10) / 10).toFixed(1)}%`;
  $('fill').style.width = $('truck').style.left = `${share}%`;

  const nextBorder = countries.findIndex((c) => c.at > driven);
  [...$('flags').children].forEach((el, i) => {
    el.classList.toggle('passed', countries[i].at <= driven);
    el.classList.toggle('next', i === nextBorder);
  });

  const here = countries.findLast((c) => c.at <= driven);
  const city = nearestCity(progress.pointsUntil(driven).at(-1));
  $('now').replaceChildren(
    ...(here ? [flag(here.code), ` ${countryName.of(here.code.toUpperCase())}`] : []),
    city ? `${here ? ' · ' : ''}near ${city}` : '',
  );
  const border = countries[nextBorder];
  $('border').replaceChildren(...(border
    ? [flag(border.code), ` ${countryName.of(border.code.toUpperCase())} · ${km(border.at - driven)}`]
    : ['None left']));

  const next = stops.find((s) => s.at > driven);
  const target = next ?? { name: nearestCity(progress.points.at(-1)) ?? 'Finish', at: total };
  const previous = stops.findLast((s) => s.at <= driven)?.at ?? 0;
  const arrived = driven >= total - 100;
  $('stop-title').textContent = next ? 'Next stop' : 'Finish';
  $('stop').textContent = arrived
    ? `${target.name} · arrived`
    : `${target.name.replace(/^[^:]*stop:\s*/i, '')} · ${km(target.at - driven)} · ≈${duration(driveTime(target.at - driven))}`;
  $('stop-fill').style.width = `${(driven - previous) / (target.at - previous || 1) * 100}%`;
  $('distance').textContent = `${Math.round(toKm(driven)).toLocaleString('en')} / ${km(total)}`;
}

// Counts down to the start, then up from it.
const START = ROUTE === EVENT.route ? Date.parse(EVENT.start) : NaN;
function tickClock() {
  $('clock-item').hidden = Number.isNaN(START);
  const seconds = Math.floor(Math.abs(START - Date.now()) / 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const days = Math.floor(seconds / 86400);
  $('clock-title').textContent = Date.now() < START ? 'Starts in' : 'On the road';
  $('clock').textContent = `${days ? `${days} d ` : ''}${pad(Math.floor(seconds / 3600) % 24)}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}

async function pollRoute() {
  try {
    const next = await getJson(`/api/routes/${encodeURIComponent(ROUTE)}`);
    if (next.points.length > 1 && next.updatedAt !== route?.updatedAt) {
      route = next;
      progress = new RouteProgress(route);
      at = previewDistance(params, progress) ?? at ?? loadProgress(ROUTE);
      $('bar').hidden = false;
      buildTrack();
      render();
    }
  } catch (err) {
    console.warn('Route not loaded, retrying:', err.message);
  }
  setTimeout(pollRoute, progress ? ROUTE_POLL_MS : PLAYER_POLL_MS);
}

async function pollPlayers() {
  if (progress && hasStarted(ROUTE)) {
    for (const query of PLAYERS) {
      const player = await findPlayer(query).catch(() => null);
      const driven = progress.driven([player], at);
      if (driven === null) continue;
      at = driven;
      storeProgress(ROUTE, at);
      render();
      break;
    }
  }
  setTimeout(pollPlayers, PLAYER_POLL_MS);
}

window.addEventListener('resize', () => { if (progress) spreadFlags(); });
setInterval(tickClock, 1000);
tickClock();
pollRoute();
if (!params.has('preview')) pollPlayers();
getJson('/meta/TMP/Cities.json')
  .then((list) => { cities = list; if (progress) render(); })
  .catch((err) => console.warn('No city names:', err.message));
