import type { CityMap } from "./map/CityMap.ts";
import { store } from "./store.ts";
import { plural, riderName, tidy } from "./text.ts";

export const map: { current: CityMap | null } = { current: null };

/** Wait for the engine's next round, then count the orders it moved for this reason. */
async function movedSince(second: number, why: string): Promise<number> {
  await new Promise((r) => setTimeout(r, 900));
  return new Set(store.decisions.filter((d) => d.why === why && d.t >= second * 1000 && (d.kind === "moved" || d.kind === "waiting")).map((d) => d.o)).size;
}
const roadName = (e: number) => store.city.names[store.city.edges[e]![4]]!;
const note = (raw: string, step?: string) => { const text = tidy(raw); store.say(text); if (step) store.tick(step, text); else if (store.guide.note) { store.guide.note = text; store.bump(); } };

export async function dropOrder(x: number, y: number) {
  const r = await store.send({ type: "order.place", x, y }); if (!r?.order) return;
  map.current?.pulse(x, y, "ink"); store.tool = "select"; store.select({ kind: "order", id: r.order }); store.tab = "orders";
  store.tick("drop", `Order ${r.order} is in. The reason for the rider it got is in the panel.`);
}
export async function setRoad(edge: number, open: boolean) {
  const at = store.live.v, r = await store.send({ type: "road.set", edge, open }); if (!r) return;
  const c = store.city, [a, b] = c.edges[edge]!; map.current?.pulse((c.nodes[a * 2]! + c.nodes[b * 2]!) / 2, (c.nodes[a * 2 + 1]! + c.nodes[b * 2 + 1]!) / 2, open ? "ok" : "late");
  const moved = await movedSince(at, open ? "reopen" : "closure");
  note(`${open ? "Reopened" : "Closed"} ${roadName(edge)}. ${r.affected || moved ? `${plural(r.affected ?? 0, "rider")} took a new route, ${plural(moved, "order")} changed hands.` : "No plans had to change."}`);
}
/** Cut the city in two along the river, or join it again. */
async function setBridges(open: boolean) {
  const at = store.live.v, c = store.city, todo = c.bridges.filter((e) => store.live.closed.includes(e) === open);
  for (const e of todo) { const n = c.edges[e]![0]; map.current?.pulse(c.nodes[n * 2]!, c.nodes[n * 2 + 1]!, open ? "ok" : "late"); }
  const r = await Promise.all(todo.map((edge) => store.send({ type: "road.set", edge, open }))); if (r.some((x) => !x)) return;
  const moved = await movedSince(at, open ? "reopen" : "closure"), n = r.reduce((s, x) => s + (x?.affected ?? 0), 0);
  note(open ? `The bridges are open again. ${plural(n, "rider")} changed route.` : `Every bridge is closed. ${plural(n, "rider")} stopped or turned back, ${plural(moved, "order")} changed hands, and new orders go to riders on their own side of the river.`, open ? undefined : "road");
}
export const bridgesClosed = () => store.city.bridges.every((e) => store.live.closed.includes(e));
export async function setRain(zone: number, on: boolean) {
  const at = store.live.v, r = await store.send({ type: "rain.set", zone, on }); if (!r) return;
  const moved = await movedSince(at, "rain"), z = store.city.zones[zone]!.name;
  note(on ? `Rain over ${z}: slower roads and more orders for 10 minutes. ${plural(moved, "order")} changed hands.` : `The rain over ${z} has stopped.`, on ? "rain" : undefined);
}
export async function setSignal(zone: number, online: boolean) {
  const r = await store.send({ type: "region.set", zone, online }); if (!r) return;
  const z = store.city.zones[zone]!.name;
  note(online ? `${z} is back in contact. Riders there are sending what they stored.` : `No signal in ${z}. ${plural(r.affected ?? 0, "rider")} there will go quiet; their orders are reassigned after 12 seconds.`, online ? undefined : "signal");
}
export async function assign(order: number, rider: number) {
  const r = await store.send({ type: "order.assign", order, courier: rider }); if (!r) return;
  note(`Order ${order} given to ${riderName(store.city, rider)}.${r.affected ? " Their other order went back to the engine." : ""}`); store.select({ kind: "order", id: order });
}
export async function release(order: number) { if (await store.send({ type: "order.release", order })) note(`The engine can move order ${order} again.`); await store.refresh(); }
export async function cancel(order: number) { if (await store.send({ type: "order.cancel", order })) note(`Order ${order} cancelled.`); await store.refresh(); }
export async function rewind(seconds = 180) {
  const from = store.series[0]?.[0] ?? store.live.v; store.pick = null;
  await store.seek(Math.max(from, store.live.v - seconds)); store.play(true); store.tick("rewind", "Playing the last few minutes again. Drag the strip to any moment.");
}

export function runStep(id: string) {
  const m = map.current; if (store.past) store.goLive();
  if (id === "drop") { m?.goTo(44000, 50000); void dropOrder(44000, 50000); }
  else if (id === "road") { store.select(null); m?.home(); void setBridges(bridgesClosed()); }
  else if (id === "rain") { m?.home(); void setRain(4, true); }
  else if (id === "signal") { m?.home(); void setSignal(1, false); }
  else void rewind();
}
