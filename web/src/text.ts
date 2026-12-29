import type { City } from "../../core/city.ts";
import type { Decision, OrderView } from "../../core/types.ts";

/** The city clock: second 0 is 18:00. */
export function clock(ms: number, seconds = false): string {
  const s = 18 * 3600 + Math.floor(ms / 1000), p = (n: number) => String(n).padStart(2, "0");
  return `${p(Math.floor(s / 3600) % 24)}:${p(Math.floor(s / 60) % 60)}${seconds ? `:${p(s % 60)}` : ""}`;
}
export const mins = (ms: number): string => {
  const m = Math.abs(ms) / 60000;
  return m < 1 ? "under 1 min" : `${Math.round(m)} min`;
};
/** m:ss, for lists where the exact gap decides what to do first. */
export const gap = (ms: number): string => { const s = Math.round(Math.abs(ms) / 5000) * 5; return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
/** The engine prices a trip with no open road at an hour, so a gap this big means the way is blocked. */
export const blocked = (slack: number) => slack < -2_700_000;
export const spare = (slack: number): string => (blocked(slack) ? "No open road to the customer" : slack < 0 ? `${mins(slack)} late` : `${mins(slack)} to spare`);
export const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

export const riderName = (c: City, id: number) => c.couriers[id - 1] ?? `Rider ${id}`;
export const storeName = (c: City, i: number) => c.stores[i]?.name ?? "store";

/** Street and zone of a junction, e.g. "Heron Lane, Tannery". */
export function address(c: City, node: number): string {
  let best = -1;
  for (let i = 0; i < c.edges.length; i++) { const e = c.edges[i]!; if ((e[0] === node || e[1] === node) && (best < 0 || e[3] < c.edges[best]![3])) best = i; }
  return `${best < 0 ? "Unnamed road" : c.names[c.edges[best]![4]]}, ${c.zones[c.nodeZone[node]!]!.name}`;
}

export const statusText = (o: OrderView): string =>
  o.h ? "Collected by a rider out of contact" : ["Waiting for a rider", "Rider on the way to the store", "On the way to the customer", "Delivered", "Cancelled"][o.s]!;

const AFTER: Record<string, string> = {
  closure: "after a road closure", reopen: "after a road reopened", rain: "after the weather changed", outage: "because its rider went out of contact",
  review: "at the 30-second review", manual: "to make room for a dispatcher's change", new: "in this round",
};

/** One plain sentence or two saying why the dispatcher engine chose what it chose. */
export const explain = (c: City, d: Decision, store: string): string => tidy(reason(c, d, store));
/** Rider names end in an initial and a dot; don't let a sentence add a second one. */
export const tidy = (s: string) => s.replaceAll("..", ".");
function reason(c: City, d: Decision, store: string): string {
  const who = riderName(c, d.c), eta = blocked(d.slack) ? "There is no open road to the customer right now." : d.slack < 0 ? `Likely ${mins(d.slack)} late.` : `${mins(d.slack)[0]!.toUpperCase()}${mins(d.slack).slice(1)} to spare.`;
  if (d.kind === "waiting") return "No rider can take it within 8 minutes. It goes back to the front of the queue.";
  if (d.kind === "corrected") return `${who} had already collected it while out of contact, so it stays with them.`;
  if (d.kind === "manual") return `A dispatcher gave it to ${who}. The engine won't move it. ${eta}`;
  const there = d.freeIn > 30_000 ? `${who} finishes a drop in ${mins(d.freeIn)}, then rides ${mins(d.ride)} to ${store}.` : `${who} is ${mins(d.ride)} from ${store}.`;
  const lead = d.kind === "moved" ? `Moved from ${riderName(c, d.from)} ${AFTER[d.why] ?? ""}. ` : "";
  let why = "No rider with room can get there sooner.";
  if (d.near !== d.c) why = d.nearFor ? `${riderName(c, d.near)} was nearer (${mins(d.nearRide)}) but is worth more on order ${d.nearFor}.` : `${riderName(c, d.near)} could get there first, but would ride further and still wait for the order to be packed.`;
  return `${lead}${there} ${why} ${eta}`;
}
export const decisionTitle = (c: City, d: Decision): string =>
  d.kind === "waiting" ? `Order ${d.o} back in the queue` : d.kind === "moved" ? `Order ${d.o}: ${riderName(c, d.from)} → ${riderName(c, d.c)}` : `Order ${d.o} → ${riderName(c, d.c)}`;
