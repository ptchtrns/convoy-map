# ETS2 Navigator

Interactive Euro Truck Simulator 2 map with saved custom routes, a stream-overlay mode and live TruckersMP location.

Built on:

- **Map tiles + city data:** [nulijiazaizhong/ETS2-map-toolkit](https://github.com/nulijiazaizhong/ETS2-map-toolkit) (MIT, game version 1.62, rendered with [TsMap](https://github.com/dariowouters/ts-map)). Map © SCS Software.
- **Live positions:** the TruckersMP tracker API used by [ets2map.com](https://ets2map.com) (`tracker.ets2map.com/v3`).
- **Map engine:** [Leaflet](https://leafletjs.com).
- **Road network (optional, for *Follow roads*):** extracted from your own ETS2 install with the parser and graph generator of [truckermudgeon/maps](https://github.com/truckermudgeon/maps) (GPL-3.0; used as an external tool, none of its code is included here).

## Run

```bash
npm install
npm start            # http://127.0.0.1:8080
```

`PORT=9000 npm start` changes the port. `HOST=0.0.0.0 npm start` exposes it on your LAN (there is no login, so anyone who can reach it can edit routes).

Tiles are downloaded from GitHub on first view and cached in `cache/`; after that, areas you have already viewed load offline. Routes are stored in `data/routes.json`. The local server is single-user: every saved route is listed and editable.

## Features

- **Start screen:** opening the site without URL parameters shows a dialog to pick the route (the event route by default), map data and an optional TruckersMP ID or name, then *Open the map* or set up a stream overlay (with a player it stays centred on them, without one it shows the whole route; *Copy URL* gives the link for an OBS Browser Source). Everything else is in the side menu behind the **☰ Menu** button.
- **Map data:** TruckersMP map (default), base game with all DLC, or ProMods variants.
- **Zoom:** preset buttons (Europe / Country / Region / City / Street), mouse wheel and +/− in 0.25–0.5 steps, up to 2 levels past native tile detail.
- **Custom routes:** *New* → *Edit waypoints* → click the map to add points, drag to move, click the line to insert, right-click a point to remove. *+ City* appends the city chosen in *Find city*. *Save* stores the route on the server. With *Follow roads* on, each leg between waypoints takes the fastest road route (one-way roads and ferries included); add waypoints to force a different road. Without road data the route is drawn as straight lines. Lengths are shown at the in-game 1:19 scale and are approximate (cities use a different scale in-game, and ferry crossings are counted).
- **TruckersMP:** enter your TruckersMP ID (recommended) or exact in-game name → *Track*. The position updates every 3 s, with a heading arrow. Dragging the map turns off *Keep player centred*.
- **Stream overlay:** set up the view (zoom, route, tracked player), choose background/shape, then *Copy overlay URL* and add it as an **OBS Browser Source**. The overlay hides all UI, follows the player and reloads the saved route every 10 s, so route edits appear on stream without touching OBS.

### Overlay URL parameters

| Param | Values |
| --- | --- |
| `overlay` | `1` |
| `tiles` | `TMP`, `Europe`, `TMP_Promods`, `Europe_Promods` |
| `zoom` | `0`–`10` (fractional allowed) |
| `route` | saved route id |
| `tmp` | TruckersMP ID or name |
| `follow` | `1` keep player centred, `0` fixed view |
| `x`, `y` | game coordinates of the view centre (when not following) |
| `bg` | `transparent` (roads only) or `dark` (with country background) |
| `shape` | `rect` or `circle` (minimap) |
| `labels` | `1` / `0` city names |

## Hosting on Cloudflare

The hosted site (https://convoy2027.ptchtrns.com) runs as a Cloudflare Worker (`worker/index.mjs`, config in `wrangler.jsonc`):

```bash
npm run dev:cf    # local Worker with simulated KV
npm run deploy    # build dist/ and deploy
```

`npm run build:site` assembles `dist/` (the app, Leaflet, `roadgraph/europe.bin` if built, and the presets) as static assets. The Worker proxies `/tiles/*` and `/meta/*` from GitHub with edge caching and stores saved routes in the `ROUTES` KV namespace. Route validation is shared with the local server in `lib/routes.mjs`.

There are no accounts. Each browser keeps a random token in localStorage and only it can list, change or delete the routes it saved; anyone with a route's link can view it (overlays need that) and save their own copy. Clearing browser data loses edit access to those routes. Saves are rate-limited per IP (best effort).

Free-plan limits to keep in mind: 100,000 Worker requests per day (every map tile counts, static files do not) and 1,000 KV writes per day (a save is two writes).

## Notes

- Only tracks players while they are on TruckersMP. Single-player position would need the ETS2 telemetry SDK plugin, which is not included.
- The map data is pinned to a toolkit commit. To pull newer tiles: `MAP_DATA_REF=main npm start` (cached by ref, so old and new tiles stay separate).

## Follow roads (road network)

Routing needs a road network built from your own game files. It is not downloaded or committed (it is derived from SCS game data), and only needs rebuilding after a game update.

```bash
# 1. truckermudgeon/maps tools (once)
git clone --recurse-submodules https://github.com/truckermudgeon/maps.git ~/src/maps
cd ~/src/maps && npm install && npm run build -w packages/clis/parser

# 2. parse the game and build its routing graph (~2 min)
npx tsx packages/clis/parser/index.ts -i "<path to Euro Truck Simulator 2>" -o ~/src/ets2-parsed
node --max-old-space-size=12000 node_modules/tsx/dist/cli.mjs packages/clis/generator/index.ts graph -m europe -i ~/src/ets2-parsed -o ~/src/ets2-parsed

# 3. convert it for this app -> roadgraph/europe.bin (~14 MB)
cd <this project> && npm run build:roads -- ~/src/ets2-parsed
```

Restart `npm start`; the *Follow roads* box becomes available. Routing runs in the browser (a Web Worker), so the server does no route calculation. Saved routes store their road geometry, so the stream overlay never downloads the road network. Only DLC you own are in the network.

To make an event preset follow roads: `npm run bake:preset -- presets/<id>.json`.

## Event presets

Read-only routes live in `presets/<id>.json` (same fields as a saved route: `name`, `color` `#rrggbb`, `points` as `[x, y]` game coordinates, optional `followRoads` and `legs` written by `bake:preset`, optional `restStops` as `[{ "name": "…", "point": [x, y] }]` drawn as labelled **P** markers; extra fields such as `description` are ignored by the app). They appear under **Event presets** in the route list and can be used in an overlay with `route=<id>`, e.g. `route=convoy-into-2027`. Editing a preset and pressing *Save* stores your own copy. Restart the server after adding a preset.
