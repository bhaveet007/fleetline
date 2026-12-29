import type { Engine } from "./engine.ts";
import { RISK, STATUS, type Courier, type CourierView, type Delta, type Kpi, type Order, type OrderView, type Snapshot, type State } from "./types.ts";

export const courierView = (c: Courier): CourierView => [c.id, c.x, c.y, c.stage, c.carry, c.next, c.lost ? 1 : 0];
export const orderView = (o: Order): OrderView => ({
  id: o.id, s: o.status, st: o.store, d: o.drop, t: o.placed, r: o.ready, p: o.promise, e: o.eta, k: o.risk, c: o.courier, n: o.pinned ? 1 : 0, h: o.hold ? 1 : 0,
});

export function kpi(s: State): Kpi {
  const k: Kpi = { waiting: 0, active: 0, tight: 0, late: 0, idle: 0, lost: 0, delivered: s.counters.delivered, onTime: s.counters.onTime, doorMs: s.counters.doorMs };
  for (const o of s.orders) if (o.status < STATUS.DELIVERED) {
    k.active++; if (o.status === STATUS.WAITING) k.waiting++;
    if (o.risk === RISK.TIGHT) k.tight++; else if (o.risk === RISK.LATE) k.late++;
  }
  for (const c of s.couriers) if (c.lost) k.lost++; else if (!c.carry && !c.next) k.idle++;
  return k;
}

/** The state a screen holds. Built from a snapshot, moved forward by deltas; the same code runs in both places. */
export class LiveView {
  v = 0; couriers = new Map<number, CourierView>(); orders = new Map<number, OrderView>();
  closed: number[] = []; rain: number[] = []; offline: number[] = [];

  load(s: Snapshot) {
    this.v = s.v; this.couriers = new Map(s.c.map((c) => [c[0], c])); this.orders = new Map(s.o.map((o) => [o.id, o]));
    this.closed = s.closed; this.rain = s.rain; this.offline = s.offline;
  }
  /** False means a gap or a mismatch: the caller must ask for a snapshot. */
  apply(d: Delta): boolean {
    if (d.v <= this.v) return true;
    if (d.v !== this.v + 1) return false;
    this.v = d.v;
    for (const c of d.c) this.couriers.set(c[0], c);
    for (const o of d.o) this.orders.set(o.id, o);
    for (const id of d.gone) this.orders.delete(id);
    if (d.closed) this.closed = d.closed;
    if (d.rain) this.rain = d.rain;
    if (d.offline) this.offline = d.offline;
    return d.dig === undefined || d.dig === this.digest();
  }
  digest(): number {
    let h = 0x811c9dc5;
    const mix = (n: number) => { h = Math.imul(h ^ (n | 0), 16777619) >>> 0; };
    for (const id of [...this.couriers.keys()].sort((a, b) => a - b)) for (const v of this.couriers.get(id)!) mix(v);
    for (const id of [...this.orders.keys()].sort((a, b) => a - b)) {
      const o = this.orders.get(id)!;
      for (const v of [o.id, o.s, o.st, o.d, o.t, o.r, o.p, o.e, o.k, o.c, o.n, o.h]) mix(v);
    }
    for (const l of [this.closed, this.rain, this.offline]) { mix(-1); for (const v of l) mix(v); }
    return h;
  }
  snapshot(k: Kpi, dec: Snapshot["dec"]): Snapshot {
    return { v: this.v, c: [...this.couriers.values()], o: [...this.orders.values()], closed: this.closed, rain: this.rain, offline: this.offline, dec, kpi: k, dig: this.digest() };
  }
}

const DIGEST_EVERY = 8;

/** Turns each engine step into a delta and keeps enough history for reconnects and replay. */
export class Feed {
  readonly live = new LiveView(); private e: Engine;
  readonly deltas: Delta[] = []; readonly keys: Snapshot[] = [];
  readonly marks: { v: number; kind: string; ref: number }[] = [];
  static readonly KEEP = 1800; static readonly KEY_EVERY = 60; static readonly RESUME = 400;

  constructor(e: Engine) { this.e = e; this.reset(); }

  private reset() {
    const s = this.e.s;
    this.live.load({
      v: s.tick, c: s.couriers.map(courierView), o: s.orders.map(orderView), closed: s.closed.slice(), rain: s.rain.map((r) => r.z),
      offline: s.offline.map((r) => r.z), dec: [], kpi: kpi(s), dig: 0,
    });
    this.keys.push(this.live.snapshot(kpi(s), s.decisions.slice(-60)));
  }

  /** Call once after every engine step. */
  capture(): Delta {
    const e = this.e, s = e.s;
    const d: Delta = {
      v: s.tick, c: [...e.touchedC].sort((a, b) => a - b).map((id) => courierView(s.couriers[id - 1]!)),
      o: [...e.touchedO].sort((a, b) => a - b).map((id) => orderView(e.order(id)!)), gone: e.goneO, dec: e.newDec, kpi: kpi(s),
    };
    if (e.control) {
      const was = { c: this.live.closed.length, r: this.live.rain, o: this.live.offline };
      d.closed = s.closed.slice(); d.rain = s.rain.map((r) => r.z); d.offline = s.offline.map((r) => r.z);
      if (d.closed.length > was.c) this.marks.push({ v: d.v, kind: "closure", ref: d.closed[d.closed.length - 1]! });
      for (const z of d.rain) if (!was.r.includes(z)) this.marks.push({ v: d.v, kind: "rain", ref: z });
      for (const z of d.offline) if (!was.o.includes(z)) this.marks.push({ v: d.v, kind: "outage", ref: z });
    }
    this.live.apply(d);
    if (d.v % DIGEST_EVERY === 0) d.dig = this.live.digest();
    this.deltas.push(d);
    if (d.v % Feed.KEY_EVERY === 0) this.keys.push(this.live.snapshot(d.kpi, s.decisions.slice(-60)));
    if (this.deltas.length > Feed.KEEP) this.deltas.shift();
    // A key frame is useful only if every delta after it is still held.
    while (this.keys.length > 1 && this.keys[0]!.v < this.deltas[0]!.v - 1) this.keys.shift();
    while (this.marks.length && this.marks[0]!.v < this.keys[0]!.v) this.marks.shift();
    return d;
  }

  now(): Snapshot { return this.live.snapshot(kpi(this.e.s), this.e.s.decisions.slice(-60)); }

  /** Deltas after `since`, or null when the gap is too old and the client needs a snapshot. */
  since(v: number): Delta[] | null {
    if (v > this.live.v || this.live.v - v > Feed.RESUME) return null;
    if (v === this.live.v) return [];
    const first = this.deltas[0];
    return first && v >= first.v - 1 ? this.deltas.slice(v + 1 - first.v) : null;
  }

  /** The key frame at or before `v` and up to `n` deltas that follow it. */
  replay(v: number, n: number): { key: Snapshot; deltas: Delta[] } {
    let key = this.keys[0]!;
    for (const k of this.keys) if (k.v <= v) key = k;
    const first = this.deltas[0]?.v ?? 0;
    return { key, deltas: this.deltas.slice(Math.max(0, key.v + 1 - first), Math.max(0, key.v + 1 - first) + n) };
  }

  /** One point per 10 city seconds for the timeline strip: [version, active, tight, late, waiting]. */
  series(): number[][] {
    const out: number[][] = [];
    for (const d of this.deltas) if (d.v % 10 === 0) out.push([d.v, d.kpi.active, d.kpi.tight, d.kpi.late, d.kpi.waiting]);
    return out;
  }
}
