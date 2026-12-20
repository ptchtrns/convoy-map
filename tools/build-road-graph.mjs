// Builds roadgraph/europe.bin, the compact road network used for "follow roads" routing.
//
// Input: a directory produced by the truckermudgeon/maps tools (https://github.com/truckermudgeon/maps)
// run against your own ETS2 install:
//   npx parser -i "<ETS2 dir>" -o <dir>
//   npx generator graph -m europe -i <dir> -o <dir>
// Usage:
//   npm run build:roads -- <dir>
//
// Output layout (little-endian), read by public/road-graph.js:
//   header   u32 magic 'ERG1', u32 nodeCount N, u32 edgeCount E, u32 geomPointCount G, f32 maxSpeed (m/s)
//   f32[N]   node x            f32[N] node y
//   u32[2N+1] edge offsets per state (state = node * 2 + dir, dir 0 forward / 1 backward)
//   u32[E]   target state      f32[E] distance (m)      f32[E] duration (s)
//   u32[E+1] geometry offsets  f32[2G] intermediate points [x, y] of each edge (endpoints excluded)
//   u8[E]    flags (1 = ferry)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const inputDir = process.argv[2];
if (!inputDir) {
  console.error('usage: npm run build:roads -- <dir with europe-graph.json, europe-nodes.json, europe-roads.json, europe-ferries.json>');
  process.exit(1);
}
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'roadgraph', 'europe.bin');
const MAGIC = 0x31475245; // 'ERG1'
const FERRY = 1;

const read = (name) => {
  console.log(`reading ${name}…`);
  return JSON.parse(readFileSync(join(inputDir, name), 'utf8'));
};

const graph = read('europe-graph.json').graph; // [uid, { forward: Neighbor[], backward: Neighbor[] }][]
const allNodes = new Map(read('europe-nodes.json').map((n) => [n.uid, n]));
const roads = read('europe-roads.json');
const ferries = read('europe-ferries.json');

// ---- road adjacency: node uid -> roads touching it, for reconstructing curved geometry ----
const roadsByNode = new Map();
for (const r of roads) {
  for (const [from, to] of [[r.startNodeUid, r.endNodeUid], [r.endNodeUid, r.startNodeUid]]) {
    if (!roadsByNode.has(from)) roadsByNode.set(from, []);
    roadsByNode.get(from).push({ to, road: r });
  }
}

// ---- ferry geometry: "fromUid>toUid" -> intermediate points ----
const ferryPoints = new Map();
for (const f of ferries) {
  for (const c of f.connections) {
    const pts = c.intermediatePoints.map((p) => [p.x, p.y]);
    ferryPoints.set(`${f.nodeUid}>${c.nodeUid}`, pts);
    ferryPoints.set(`${c.nodeUid}>${f.nodeUid}`, pts.slice().reverse());
  }
}

// Cubic Hermite curve between two road nodes; ETS2 road items are drawn this way.
function roadCurve(a, b) {
  const dist = Math.hypot(b.x - a.x, b.y - a.y);
  const steps = Math.min(8, Math.floor(Math.abs(Math.tan(a.rotation - b.rotation)) * 20) + 1);
  const m0 = [Math.cos(a.rotation) * dist, Math.sin(a.rotation) * dist];
  const m1 = [Math.cos(b.rotation) * dist, Math.sin(b.rotation) * dist];
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const t2 = t * t;
    const t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    pts.push([
      h00 * a.x + h10 * m0[0] + h01 * b.x + h11 * m1[0],
      h00 * a.y + h10 * m0[1] + h01 * b.y + h11 * m1[1],
    ]);
  }
  return pts;
}

// Graph edges collapse chains of road items. Walk the road items between the two graph nodes
// (bounded by the edge's own length) and return the curve points between them, or [] when the
// edge crosses a prefab (junction), which is then drawn straight.
function edgeGeometry(fromUid, toUid, edgeLength) {
  const limit = edgeLength * 1.1 + 20;
  const stack = [{ uid: fromUid, len: 0, path: [] }];
  const seen = new Set([fromUid]);
  while (stack.length) {
    const { uid, len, path } = stack.pop();
    for (const { to, road } of roadsByNode.get(uid) ?? []) {
      if (seen.has(to)) continue;
      const nextLen = len + road.length;
      if (nextLen > limit) continue;
      const step = [...path, { road, reversed: road.startNodeUid !== uid }];
      if (to === toUid) return curvePoints(step);
      seen.add(to);
      stack.push({ uid: to, len: nextLen, path: step });
    }
  }
  return null;
}

function curvePoints(steps) {
  const out = [];
  for (const { road, reversed } of steps) {
    let pts = roadCurve(allNodes.get(road.startNodeUid), allNodes.get(road.endNodeUid));
    if (reversed) pts = pts.reverse();
    out.push(...pts.slice(1)); // drop the shared start point
  }
  out.pop(); // drop the edge's end node
  return out;
}

// ---- index nodes ----
const index = new Map();
const nodeIds = [];
const idOf = (uid) => {
  let i = index.get(uid);
  if (i === undefined) {
    i = nodeIds.length;
    index.set(uid, i);
    nodeIds.push(uid);
  }
  return i;
};
for (const [uid, nb] of graph) {
  idOf(uid);
  for (const e of [...nb.forward, ...nb.backward]) idOf(e.nodeUid);
}
const N = nodeIds.length;

// ---- edges grouped by state ----
const byState = Array.from({ length: 2 * N }, () => []);
for (const [uid, nb] of graph) {
  const i = index.get(uid);
  byState[i * 2].push(...nb.forward.map((e) => ({ from: uid, e })));
  byState[i * 2 + 1].push(...nb.backward.map((e) => ({ from: uid, e })));
}

const offsets = new Uint32Array(2 * N + 1);
const targets = [];
const dists = [];
const durs = [];
const flags = [];
const geomOffsets = [0];
const geom = [];
let maxSpeed = 0;
let curved = 0;
let straight = 0;

console.log(`building ${N} nodes…`);
for (let s = 0; s < 2 * N; s++) {
  offsets[s] = targets.length;
  for (const { from, e } of byState[s]) {
    const a = allNodes.get(from);
    const b = allNodes.get(e.nodeUid);
    targets.push(index.get(e.nodeUid) * 2 + (e.direction === 'forward' ? 0 : 1));
    dists.push(e.distance);
    durs.push(e.duration);
    flags.push(e.isFerry ? FERRY : 0);
    const euclid = Math.hypot(b.x - a.x, b.y - a.y);
    if (e.duration > 0) maxSpeed = Math.max(maxSpeed, euclid / e.duration);

    let pts;
    if (e.isFerry) pts = ferryPoints.get(`${from}>${e.nodeUid}`) ?? [];
    else {
      pts = edgeGeometry(from, e.nodeUid, e.distance);
      if (pts) curved++;
      else { straight++; pts = []; }
    }
    for (const [x, y] of pts) geom.push(x, y);
    geomOffsets.push(geom.length / 2);
  }
}
offsets[2 * N] = targets.length;
const E = targets.length;
const G = geom.length / 2;

const nodeX = new Float32Array(N);
const nodeY = new Float32Array(N);
nodeIds.forEach((uid, i) => {
  const n = allNodes.get(uid);
  nodeX[i] = n.x;
  nodeY[i] = n.y;
});

const header = new ArrayBuffer(20);
const hv = new DataView(header);
hv.setUint32(0, MAGIC, true);
hv.setUint32(4, N, true);
hv.setUint32(8, E, true);
hv.setUint32(12, G, true);
hv.setFloat32(16, maxSpeed * 1.001, true);

const parts = [
  new Uint8Array(header),
  nodeX, nodeY, offsets,
  Uint32Array.from(targets), Float32Array.from(dists), Float32Array.from(durs),
  Uint32Array.from(geomOffsets), Float32Array.from(geom),
  Uint8Array.from(flags),
];
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, Buffer.concat(parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength))));

console.log(`nodes ${N}, edges ${E}, curve points ${G}, max speed ${maxSpeed.toFixed(1)} m/s`);
console.log(`edges with road curves ${curved}, drawn straight (junctions) ${straight}`);
console.log(`wrote ${OUT}`);
