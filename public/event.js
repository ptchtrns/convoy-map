// Everything specific to the event. Empty fields are hidden on the site.
export const EVENT = {
  title: 'CONVOY INTO 2027',
  route: 'convoy-into-2027', // presets/<id>.json
  start: '2026-12-26T09:00:00Z', // until then nobody's position counts as progress
  streamUrl: 'https://www.youtube.com/live/zxPr4GsB4ao',
  // Shown live on the map. The first one who is online and on the route sets the convoy's progress.
  crew: [ // { name: 'Shown name', tmp: 'TruckersMP ID or exact name' }
    { name: 'ptchtrns', tmp: 'ptchtrns' },
  ],
  intro: "You're invited to join the \"Into 2027\" New Year convoy! We'll be covering around 9,000 kilometres across "
    + 'Europe, so set aside a whole day for it or join us for part of the route.',
  info: [ // the start time is added in the visitor's own time zone
    ['Starting point', 'Algeciras bus station'],
    ['Distance', '± 9,000 km'],
    ['Travel time', 'Estimated 7–9 hours'],
    ['Server', 'Simulation 1'],
    ['CB radio', 'Channel 11'],
    ['Vehicles', 'Truck, bus or car'],
    ['Cargo', 'Generate your own job through the TruckersMP menu'],
  ],
  rules: [
    'Rest stops are mandatory and last 15 minutes each.',
    "Follow the traffic rules, even where it isn't required.",
    'Stick to the speed limits too. If someone falls behind, we slow down by 10–20 km/h.',
    'Announce upcoming stops and manoeuvres in chat or over the CB radio.',
    'Ideally, the slowest participant should drive at the front.',
  ],
  dlcs: [
    ['Iberia', 'Spain'],
    ['Vive la France!', 'France and the island'],
    ['Italia', 'Italy and the island'],
    ['West Balkans', 'Albania, Montenegro, Serbia, Croatia, Slovenia'],
    ['Going East!', 'Poland'],
    ['Beyond the Baltic Sea', 'Lithuania, Latvia, Russia, Finland'],
    ['Nordic Horizons', 'Finland, Norway'],
    ['No DLC needed', 'Austria, Germany'],
  ],
  dlcNote: "Missing a DLC? No problem: just drive the part of the route that's available to you.",
};
