// Adds road geometry to an event preset so it follows roads everywhere, including stream overlays
// (which never download the road graph). Requires roadgraph/europe.bin (npm run build:roads).
// Usage: npm run bake:preset -- presets/<id>.json
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RoadGraph } from '../public/road-graph.js';

const file = process.argv[2];
if (!file) {
  console.error('usage: npm run bake:preset -- presets/<id>.json');
  process.exit(1);
}
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = readFileSync(join(root, 'roadgraph', 'europe.bin'));
const graph = new RoadGraph(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));

const preset = JSON.parse(readFileSync(file, 'utf8'));
const round = (v) => Math.round(v * 10) / 10;
const name = (i) => preset.stops?.[i] ?? `#${i + 1}`;

const legs = [];
for (let i = 0; i < preset.points.length - 1; i++) {
  const route = graph.route(preset.points[i], preset.points[i + 1]);
  if (!route) console.warn(`no road between ${name(i)} and ${name(i + 1)}; drawn straight`);
  legs.push(route ? route.points.map(([x, y]) => [round(x), round(y)]) : null);
}

// one leg per line keeps the file diffable
const { legs: _old, ...rest } = preset;
const json = JSON.stringify({ ...rest, followRoads: true }, null, 2)
  .replace(/\[\s+(-?[\d.]+),\s+(-?[\d.]+)\s+\]/g, '[$1, $2]')
  .replace(/\n}$/, '');
const legLines = legs.map((leg) => `    ${JSON.stringify(leg)}`).join(',\n');
writeFileSync(file, `${json},\n  "legs": [\n${legLines}\n  ]\n}\n`);
console.log(`${file}: ${legs.filter(Boolean).length}/${legs.length} legs follow roads, ${legs.reduce((n, leg) => n + (leg?.length ?? 0), 0)} points`);
