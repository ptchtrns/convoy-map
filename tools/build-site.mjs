// Assembles dist/, the static files served by the Cloudflare Worker (see wrangler.jsonc):
// public/, Leaflet, country flags, the road graph (if built) and validated event presets with an index for /api/routes.
// Usage: npm run build:site
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { summary, toPreset } from '../lib/routes.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
rmSync(dist, { recursive: true, force: true });
cpSync(join(root, 'public'), dist, { recursive: true });
cpSync(join(root, 'node_modules', 'leaflet', 'dist'), join(dist, 'vendor', 'leaflet'), { recursive: true });
cpSync(join(root, 'node_modules', 'flag-icons', 'flags', '4x3'), join(dist, 'vendor', 'flags'), { recursive: true });

const graph = join(root, 'roadgraph', 'europe.bin');
if (existsSync(graph)) cpSync(graph, join(dist, 'roadgraph', 'europe.bin'));
else console.warn('roadgraph/europe.bin missing: "Follow roads" will be unavailable (see README)');

mkdirSync(join(dist, 'presets'));
const index = [];
for (const file of readdirSync(join(root, 'presets')).filter((f) => f.endsWith('.json')).sort()) {
  const preset = toPreset(file.slice(0, -'.json'.length), JSON.parse(readFileSync(join(root, 'presets', file), 'utf8')));
  writeFileSync(join(dist, 'presets', file), JSON.stringify(preset));
  index.push(summary(preset));
}
writeFileSync(join(dist, 'presets', 'index.json'), JSON.stringify(index));
console.log(`dist/ ready: ${index.length} preset(s)${existsSync(graph) ? ', road graph' : ''}`);
