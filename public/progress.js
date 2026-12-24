// Position along a route, shared by the map (app.js) and the status bar overlay (status.js).
// Distances are game metres driven on the road (ferries count as zero); MAP_SCALE converts them to in-game kilometres.
import { EVENT } from './event.js';

// ETS2 compresses the world 1:19 outside cities; in-game GPS and job distances use that scale.
export const MAP_SCALE = 19;
const MAX_OFF_ROUTE = 2500; // further from the line than this is not driving the route
const FERRY_SEGMENT = 1500; // road geometry is much denser, so longer segments are ferries
const DRIVE_SPEED = 21; // game metres per real second, about 75 km/h
// Where the route passes the same place twice, prefer the pass nearest to the last known position.
const JUMP_PENALTY = 0.02;
const MAX_JUMP_PENALTY = 500;

export const toKm = (metres) => metres * MAP_SCALE / 1000;

/** Polyline of each leg in game coordinates: road geometry when known, otherwise a straight segment. */
export function legLines(route) {
  const lines = [];
  for (let i = 0; i < route.points.length - 1; i++) {
    const road = route.followRoads ? route.legs?.[i] : null;
    lines.push([route.points[i], ...(road ?? []), route.points[i + 1]]);
  }
  return lines;
}

export class RouteProgress {
  constructor(route) {
    this.points = legLines(route).flat();
    this.at = [0]; // distance from the start at each point
    for (let i = 1; i < this.points.length; i++) {
      const [a, b] = [this.points[i - 1], this.points[i]];
      const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
      this.at.push(this.at[i - 1] + (route.followRoads && d > FERRY_SEGMENT ? 0 : d));
    }
    this.total = this.at.at(-1);
    this.stops = this.#inOrder(route.restStops);
    this.countries = this.#inOrder(route.countries);
  }

  // Stops and borders are listed in driving order, so each is looked up after the previous one.
  #inOrder(items = []) {
    let from = 0;
    return items.map((item) => {
      from = this.locate(item.point, { from }).at;
      return { ...item, at: from };
    });
  }

  /** Closest place on the route: { at: distance from the start, off: distance from the line }. */
  locate([x, y], { from = 0, near = null } = {}) {
    let best = { at: 0, off: Infinity };
    let bestCost = Infinity;
    for (let i = 1; i < this.points.length; i++) {
      if (this.at[i] < from) continue;
      const [ax, ay] = this.points[i - 1];
      const dx = this.points[i][0] - ax;
      const dy = this.points[i][1] - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
      const off = Math.hypot(x - ax - dx * t, y - ay - dy * t);
      const at = Math.max(from, this.at[i - 1] + (this.at[i] - this.at[i - 1]) * t);
      const cost = off + (near === null ? 0 : Math.min(MAX_JUMP_PENALTY, Math.abs(at - near) * JUMP_PENALTY));
      if (cost < bestCost) { bestCost = cost; best = { at, off }; }
    }
    return best;
  }

  /** Distance driven by the first of the players who is on the route, or null. */
  driven(players, near) {
    for (const p of players) {
      if (!p) continue;
      const { at, off } = this.locate([p.X, p.Y], { near });
      if (off <= MAX_OFF_ROUTE) return at;
    }
    return null;
  }

  /** Route points up to a distance, ending exactly there. */
  pointsUntil(at) {
    const found = this.at.findIndex((d) => d >= at);
    const i = found < 0 ? this.points.length - 1 : found;
    if (i < 1) return this.points.slice(0, 1);
    const [a, b] = [this.points[i - 1], this.points[i]];
    const t = Math.min(1, (at - this.at[i - 1]) / (this.at[i] - this.at[i - 1] || 1));
    return [...this.points.slice(0, i), [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]];
  }
}

/** Rough real driving time in seconds, without breaks. */
export const driveTime = (metres) => metres / DRIVE_SPEED;

// ---------- last known progress ----------
// Kept per browser so a reload, or everyone being offline during a break, does not reset it.

const eventStart = (routeId) => (routeId === EVENT.route && EVENT.start ? Date.parse(EVENT.start) : 0);
export const hasStarted = (routeId) => Date.now() >= eventStart(routeId);

export function loadProgress(routeId) {
  try {
    const saved = JSON.parse(localStorage.getItem(`progress:${routeId}`));
    return Number.isFinite(saved?.at) && saved.time >= eventStart(routeId) ? saved.at : null;
  } catch {
    return null;
  }
}

export function storeProgress(routeId, at) {
  localStorage.setItem(`progress:${routeId}`, JSON.stringify({ at, time: Date.now() }));
}

/** Distance forced by ?preview=<percent>, for setting up overlays before the event, or null. */
export function previewDistance(params, progress) {
  const percent = params.has('preview') ? Number(params.get('preview')) : NaN;
  return Number.isFinite(percent) ? progress.total * Math.max(0, Math.min(100, percent)) / 100 : null;
}
