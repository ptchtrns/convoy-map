// TruckersMP live positions via the ets2map.com tracker.
const TRACKER = 'https://tracker.ets2map.com/v3';

function pickPlayer(list, query) {
  if (/^\d+$/.test(query)) return list.find((p) => String(p.MpId) === query);
  const exact = list.find((p) => p.Name.toLowerCase() === query.toLowerCase());
  return exact || (list.length === 1 ? list[0] : undefined);
}

/** Live player by TruckersMP ID or name, or null when not online. Throws when the tracker is unreachable. */
export async function findPlayer(query) {
  const q = String(query).trim();
  const res = await fetch(`${TRACKER}/playersearch?string=${encodeURIComponent(q)}`);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return pickPlayer((await res.json()).Data || [], q) ?? null;
}
