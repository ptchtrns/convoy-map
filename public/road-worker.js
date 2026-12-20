// Runs road routing off the main thread. Request: { id, from: [x, y], to: [x, y] }.
// Reply: { id, points: [[x, y], ...] | null } (null when no road connects the points) or { id, error }.
import { RoadGraph } from './road-graph.js';

const graph = fetch('/roadgraph/europe.bin')
  .then((res) => {
    if (!res.ok) throw new Error(`road data unavailable (${res.status})`);
    return res.arrayBuffer();
  })
  .then((buffer) => new RoadGraph(buffer));

const round = (v) => Math.round(v * 10) / 10;

self.onmessage = async ({ data: { id, from, to } }) => {
  try {
    const route = (await graph).route(from, to);
    self.postMessage({ id, points: route ? route.points.map(([x, y]) => [round(x), round(y)]) : null });
  } catch (err) {
    self.postMessage({ id, error: err.message });
  }
};
