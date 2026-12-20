// Road network routing over roadgraph/europe.bin (format: see tools/build-road-graph.mjs).
// Works in browsers (Web Worker) and Node.
//
// The graph is directional: a state is (node, direction of travel after the node), so one-way roads
// and lane-specific turns are respected. Edge cost is travel time; the A* heuristic is the straight-line
// distance divided by the fastest speed found in the graph, which never overestimates.

const MAGIC = 0x31475245; // 'ERG1'
const FERRY = 1;
const GRID = 2000; // spatial index cell size, metres
const SNAP_CANDIDATES = 6;
// Search radii (metres) for snapping a point to the road network; widened until something is found.
const SNAP_RADII = [400, 1500, 5000];

export class RoadGraph {
  constructor(buffer) {
    const view = new DataView(buffer);
    if (view.getUint32(0, true) !== MAGIC) throw new Error('not a road graph file');
    const N = view.getUint32(4, true);
    const E = view.getUint32(8, true);
    const G = view.getUint32(12, true);
    this.maxSpeed = view.getFloat32(16, true);
    let off = 20;
    const take = (Type, count) => {
      const arr = new Type(buffer, off, count);
      off += count * Type.BYTES_PER_ELEMENT;
      return arr;
    };
    this.nodeX = take(Float32Array, N);
    this.nodeY = take(Float32Array, N);
    this.offsets = take(Uint32Array, 2 * N + 1);
    this.targets = take(Uint32Array, E);
    this.dist = take(Float32Array, E);
    this.dur = take(Float32Array, E);
    this.geomOffsets = take(Uint32Array, E + 1);
    this.geom = take(Float32Array, 2 * G);
    this.flags = take(Uint8Array, E);
    this.nodeCount = N;

    // scratch space reused by every search
    this.g = new Float64Array(2 * N);
    this.prevEdge = new Int32Array(2 * N);
    this.prevState = new Int32Array(2 * N);
    this.closed = new Uint8Array(2 * N);

    this.grid = new Map();
    for (let i = 0; i < N; i++) {
      const hasEdges = this.offsets[2 * i + 2] > this.offsets[2 * i];
      if (!hasEdges) continue;
      const key = this.cellKey(Math.floor(this.nodeX[i] / GRID), Math.floor(this.nodeY[i] / GRID));
      let cell = this.grid.get(key);
      if (!cell) this.grid.set(key, (cell = []));
      cell.push(i);
    }
  }

  cellKey(cx, cy) {
    return cx * 100003 + cy;
  }

  /** Routable nodes closest to (x, y), nearest first; empty if no road is within the largest radius. */
  snap(x, y) {
    for (const radius of SNAP_RADII) {
      const found = this.nearestNodes(x, y, SNAP_CANDIDATES, radius);
      if (found.length) return found;
    }
    return [];
  }

  nearestNodes(x, y, limit, radius) {
    const cx = Math.floor(x / GRID);
    const cy = Math.floor(y / GRID);
    const r = Math.ceil(radius / GRID);
    const found = [];
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        for (const i of this.grid.get(this.cellKey(cx + dx, cy + dy)) ?? []) {
          const d = Math.hypot(this.nodeX[i] - x, this.nodeY[i] - y);
          if (d <= radius) found.push([d, i]);
        }
      }
    }
    found.sort((a, b) => a[0] - b[0]);
    return found.slice(0, limit).map(([, i]) => i);
  }

  /**
   * Fastest road route between two map points (game coordinates).
   * Returns { points: [[x, y], ...], distance (m), duration (s), ferry: bool } or null when either point
   * is not near a road or no connection exists.
   */
  route([x1, y1], [x2, y2]) {
    const sources = this.snap(x1, y1);
    const goals = this.snap(x2, y2);
    if (!sources.length || !goals.length) return null;

    const goalSet = new Set(goals);
    let gx = 0;
    let gy = 0;
    for (const i of goals) { gx += this.nodeX[i]; gy += this.nodeY[i]; }
    gx /= goals.length;
    gy /= goals.length;
    let goalRadius = 0;
    for (const i of goals) goalRadius = Math.max(goalRadius, Math.hypot(this.nodeX[i] - gx, this.nodeY[i] - gy));
    const h = (node) => Math.max(0, Math.hypot(this.nodeX[node] - gx, this.nodeY[node] - gy) - goalRadius) / this.maxSpeed;

    const { g, prevEdge, prevState, closed, offsets, targets, dur } = this;
    g.fill(Infinity);
    closed.fill(0);
    const heap = new MinHeap();
    for (const node of sources) {
      for (const s of [node * 2, node * 2 + 1]) {
        g[s] = 0;
        prevEdge[s] = -1;
        heap.push(h(node), s);
      }
    }

    while (heap.size) {
      const s = heap.pop();
      if (closed[s]) continue;
      closed[s] = 1;
      const node = s >> 1;
      if (goalSet.has(node)) return this.buildPath(s);
      for (let e = offsets[s]; e < offsets[s + 1]; e++) {
        const t = targets[e];
        if (closed[t]) continue;
        const cost = g[s] + dur[e];
        if (cost < g[t]) {
          g[t] = cost;
          prevEdge[t] = e;
          prevState[t] = s;
          heap.push(cost + h(t >> 1), t);
        }
      }
    }
    return null;
  }

  buildPath(end) {
    const edges = [];
    for (let s = end; this.prevEdge[s] !== -1; s = this.prevState[s]) edges.push(this.prevEdge[s]);
    edges.reverse();
    let start = end;
    while (this.prevEdge[start] !== -1) start = this.prevState[start];

    const n0 = start >> 1;
    const points = [[this.nodeX[n0], this.nodeY[n0]]];
    let distance = 0;
    let duration = 0;
    let ferry = false;
    for (const e of edges) {
      for (let p = this.geomOffsets[e]; p < this.geomOffsets[e + 1]; p++) {
        points.push([this.geom[2 * p], this.geom[2 * p + 1]]);
      }
      const n = this.targets[e] >> 1;
      points.push([this.nodeX[n], this.nodeY[n]]);
      distance += this.dist[e];
      duration += this.dur[e];
      if (this.flags[e] & FERRY) ferry = true;
    }
    return { points, distance, duration, ferry };
  }
}

class MinHeap {
  constructor() {
    this.keys = new Float64Array(1024);
    this.vals = new Int32Array(1024);
    this.size = 0;
  }

  push(key, val) {
    if (this.size === this.keys.length) {
      const k = new Float64Array(this.size * 2); k.set(this.keys); this.keys = k;
      const v = new Int32Array(this.size * 2); v.set(this.vals); this.vals = v;
    }
    let i = this.size++;
    const { keys, vals } = this;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      keys[i] = keys[p];
      vals[i] = vals[p];
      i = p;
    }
    keys[i] = key;
    vals[i] = val;
  }

  pop() {
    const { keys, vals } = this;
    const top = vals[0];
    const key = keys[--this.size];
    const val = vals[this.size];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= this.size) break;
      if (c + 1 < this.size && keys[c + 1] < keys[c]) c++;
      if (keys[c] >= key) break;
      keys[i] = keys[c];
      vals[i] = vals[c];
      i = c;
    }
    keys[i] = key;
    vals[i] = val;
    return top;
  }
}
