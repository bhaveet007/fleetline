import { buildGraph, idiv, INF, type City, type Graph } from "./city.ts";
import { GridIndex } from "./grid.ts";
import * as L from "./log.ts";
import { FORBIDDEN, greedyMatch, minCostMatch, totalCost } from "./matching.ts";
import { below, chance } from "./rng.ts";
import { Router } from "./routing.ts";
import { Meter } from "./meter.ts";
import {
  K, RISK, STAGE, STATUS,
  type Command, type CommandResult, type Counters, type Courier, type Decision, type Device, type Ev, type Job,
  type Order, type Session, type State, type Trigger,
} from "./types.ts";

export const TICK_MS = 1000;
const PING_EVERY = 2;
const HANDOVER = 30_000, DOORSTEP = 40_000;
const LOST_AFTER = 12;
const BATCH_EVERY = 4, REVIEW_EVERY = 30, BATCH_MAX = 90, CANDIDATES = 16;
const HORIZON = 480_000, STICKY = 45_000, UNSERVED = 10_000_000, LATE_CAP = 600_000;
export const HIGH_WATER = 1800, LOW_WATER = 400;
const ADMIT = 60;
export const RAIN_TICKS = 600, OUTAGE_TICKS = 300, BURST_TICKS = 90;
const GONE_AFTER = 20;

export interface EngineOptions { couriers?: number; demand?: number; policy?: "match" | "greedy"; clock?: () => number }

const zero = (): Counters => ({
  placed: 0, delivered: 0, onTime: 0, doorMs: 0, cancelled: 0, applied: 0, dup: 0, lateEv: 0, dead: 0, shed: 0,
  batches: 0, cmpBatches: 0, cmpWins: 0, cmpGreedy: 0, cmpMatch: 0, moved: 0, cmds: 0, cmdErr: 0, conflicts: 0,
});
const fail = (code: string, message: string): CommandResult => ({ ok: false, code, message });

export function newState(city: City, seed: number, o: EngineOptions = {}): State {
  const n = o.couriers ?? 220, s: State = {
    seed, tick: 0, policy: o.policy ?? "match", demand: o.demand ?? 230,
    // Separate streams: the same seed gives the same orders whatever the dispatcher decides.
    rDemand: { s: seed >>> 0 }, rNet: { s: (seed ^ 0x51ed270b) >>> 0 }, rDevice: { s: (seed ^ 0x2545f491) >>> 0 },
    nextOrder: 1001, nextDecision: 1,
    devices: [], couriers: [], orders: [], archive: [], taken: {}, net: [], log: L.newLog(),
    dispatch: L.newGroup("dispatch", 4, 60), timeline: L.newGroup("timeline", 1, 400),
    conflating: false, pending: new Array<Ev | null>(n + 1).fill(null), heard: new Array<number>(L.PARTITIONS).fill(0),
    closed: [], rain: [], offline: [], faults: { dup: 20, delay: 20, corrupt: 1, burst: 0 }, counters: zero(),
    decisions: [], trails: {}, dirty: "", results: [],
  };
  for (let id = 1; id <= n; id++) {
    const node = city.stores[below(s.rDevice, city.stores.length)]!.node;
    s.devices.push({
      id, from: node, node, edge: -1, prog: 0, path: [], stage: STAGE.IDLE, wait: 0, carry: null, next: null,
      seq: 0, idle: below(s.rDevice, 60), inbox: [], outbox: [], offline: false,
    });
    s.couriers.push({
      id, x: city.nodes[node * 2]!, y: city.nodes[node * 2 + 1]!, node, stage: 0, etaAt: 0, carry: 0, next: 0,
      seen: 0, lost: false, top: 0, win: 0,
    });
  }
  return s;
}

/**
 * The whole backend in one deterministic step function. Given the same seed and the same commands at
 * the same ticks it makes the same decisions, in this file and in the Go server.
 */
export class Engine {
  readonly city: City; readonly g: Graph; readonly router: Router; readonly meter = new Meter();
  s: State;
  private index: GridIndex; private clock: () => number;
  private byId = new Map<number, Order>();
  private rainy: Uint8Array; private dark: Uint8Array;
  /** What the current step changed; Feed.capture reads it afterwards. */
  touchedC = new Set<number>(); touchedO = new Set<number>(); goneO: number[] = []; newDec: Decision[] = []; control = false;

  constructor(city: City, state: State, clock: () => number = () => 0) {
    this.city = city; this.s = state; this.clock = clock;
    this.g = buildGraph(city);
    this.router = new Router(this.g, city.stores.map((x) => x.node));
    this.index = new GridIndex(city.width, city.height, 6000, state.couriers.length + 1);
    this.rainy = new Uint8Array(city.zones.length); this.dark = new Uint8Array(city.zones.length);
    for (const r of state.rain) this.rainy[r.z] = 1;
    for (const r of state.offline) this.dark[r.z] = 1;
    for (const o of state.archive) this.byId.set(o.id, o);
    for (const o of state.orders) this.byId.set(o.id, o);
    for (let e = 0; e < this.g.m; e++) this.g.cost[e] = this.costNow(e);
    for (const c of state.couriers) this.place(c);
  }

  order(id: number) { return this.byId.get(id); }
  courier(id: number) { return this.s.couriers[id - 1]; }
  private get now() { return this.s.tick * TICK_MS; }

  // ---------------------------------------------------------------- roads
  private costNow(e: number) {
    if (this.s.closed.includes(e)) return INF;
    const b = this.g.base[e]!;
    return this.rainy[this.g.zone[e]!] ? idiv(b * 16, 10) : b;
  }
  private legMs(o: { store: number; drop: number }) { return Math.min(3_600_000, this.router.table(o.store)[o.drop]!); }

  /** Free position: where the rider will be when they can start another job. */
  private freeNode(c: Courier) { return c.carry ? this.byId.get(c.carry)!.drop : c.node; }
  private place(c: Courier) {
    const n = this.freeNode(c);
    this.index.set(c.id, this.city.nodes[n * 2]!, this.city.nodes[n * 2 + 1]!);
  }

  // ---------------------------------------------------------------- one second of city time
  step(cmds: { id: string; by: Session; cmd: Command }[] = []): CommandResult[] {
    const s = this.s, t0 = this.clock();
    s.tick++;
    this.touchedC.clear(); this.touchedO.clear(); this.goneO = []; this.newDec = []; this.control = false;
    const out = cmds.map((c) => this.command(c.id, c.by, c.cmd));
    this.expire();
    this.demand();
    for (const d of s.devices) this.device(d);
    this.network();
    const apply = (e: Ev) => this.apply(e);
    L.poll(s.log, s.dispatch, s.tick, apply);
    L.poll(s.log, s.timeline, s.tick, (e) => this.trail(e));
    if (s.tick % 16 === 0) L.trim(s.log, [s.dispatch, s.timeline]);
    for (const c of s.couriers) if (!c.lost && this.quiet(c)) {
      c.lost = true; this.touchedC.add(c.id);
      if (c.next) s.dirty = "outage";
    }
    if (s.dirty) this.batch(true, s.dirty);
    else if (s.tick % BATCH_EVERY === 0) { const full = s.tick % REVIEW_EVERY < BATCH_EVERY; this.batch(full, full ? "review" : "new"); }
    s.dirty = "";
    this.estimates();
    this.cleanup();
    this.meter.step.add(this.clock() - t0);
    return out;
  }

  // ---------------------------------------------------------------- commands
  private command(id: string, by: Session, cmd: Command): CommandResult {
    const s = this.s, old = s.results.find((r) => r.id === id);
    if (old) return old.r; // a retried command is answered, not run twice
    const r = this.run(by, cmd);
    s.counters.cmds++; if (!r.ok) s.counters.cmdErr++;
    s.results.push({ id, r }); if (s.results.length > 256) s.results.shift();
    return r;
  }

  private run(by: Session, cmd: Command): CommandResult {
    const s = this.s, D = by.role === "dispatcher", O = by.role === "ops", C = by.role === "customer";
    const deny = fail("forbidden", "Your role can't do that.");
    switch (cmd.type) {
      case "order.place": {
        if (O) return deny;
        if (C && s.orders.some((o) => o.owner === by.sub && o.status < STATUS.DELIVERED)) return fail("limit", "You already have an order on the way.");
        if (!(cmd.x >= 0 && cmd.y >= 0 && cmd.x <= this.city.width && cmd.y <= this.city.height)) return fail("off_map", "That point is off the map.");
        const node = this.nearestNode(cmd.x, cmd.y);
        const o = this.create(node, C ? by.sub : "desk", -1);
        return o ? { ok: true, order: o } : fail("unreachable", "No store can reach that address right now.");
      }
      case "order.assign": {
        if (!D) return deny;
        const o = this.byId.get(cmd.order), c = this.courier(cmd.courier);
        if (!o || !c) return fail("not_found", "That order or rider no longer exists.");
        if (o.status >= STATUS.PICKED || o.hold) return fail("collected", "The order has already been collected.");
        if (c.lost) return fail("offline", "That rider is out of contact.");
        const prev = c.next ? this.byId.get(c.next) : undefined;
        if (prev && prev.id !== o.id) { this.unassign(prev); prev.pinned = false; }
        const from = o.courier;
        if (from !== c.id) { if (from) this.unassign(o); this.assign(o, c); }
        o.pinned = true; s.dirty = "manual";
        this.decide({ o: o.id, c: c.id, from, kind: "manual", why: "manual", n: 0, ...this.facts(o, c), alt: 0, altBy: 0, near: 0, nearRide: 0, nearFor: 0 });
        return { ok: true, order: o.id, affected: prev && prev.id !== o.id ? 1 : 0 };
      }
      case "order.release": {
        if (!D) return deny;
        const o = this.byId.get(cmd.order);
        if (!o || o.status !== STATUS.ASSIGNED) return fail("not_found", "That order isn't waiting for pickup.");
        o.pinned = false; this.touchedO.add(o.id); s.dirty = "manual";
        return { ok: true, order: o.id };
      }
      case "order.cancel": {
        const o = this.byId.get(cmd.order);
        if (O) return deny;
        if (!o || (C && o.owner !== by.sub)) return fail("not_found", "That order doesn't exist.");
        if (o.status >= STATUS.PICKED || s.taken[o.id]) return fail("collected", "The order has already been collected.");
        if (o.courier) this.unassign(o);
        s.taken[o.id] = -1; o.status = STATUS.CANCELLED; o.done = this.now; s.counters.cancelled++;
        this.touchedO.add(o.id); this.record(K.CANCELLED, o.id, 0);
        return { ok: true, order: o.id };
      }
      case "road.set": {
        if (!D) return deny;
        if (!(cmd.edge >= 0 && cmd.edge < this.g.m)) return fail("not_found", "That road doesn't exist.");
        const i = s.closed.indexOf(cmd.edge);
        if (cmd.open === (i < 0)) return { ok: true, affected: 0 };
        if (!cmd.open && s.closed.length >= 40) return fail("limit", "Reopen a road before closing another (40 at most).");
        if (cmd.open) s.closed.splice(i, 1); else s.closed.push(cmd.edge);
        this.router.setCost(cmd.edge, this.costNow(cmd.edge));
        this.control = true; s.dirty = cmd.open ? "reopen" : "closure";
        return { ok: true, affected: this.replan(cmd.open ? null : cmd.edge) };
      }
      case "rain.set": {
        if (!D) return deny;
        if (!this.city.zones[cmd.zone]) return fail("not_found", "That zone doesn't exist.");
        s.rain = s.rain.filter((r) => r.z !== cmd.zone);
        if (cmd.on) s.rain.push({ z: cmd.zone, until: s.tick + RAIN_TICKS });
        return { ok: true, affected: this.weather(cmd.zone, cmd.on) };
      }
      case "region.set": {
        if (C) return deny;
        if (!this.city.zones[cmd.zone]) return fail("not_found", "That zone doesn't exist.");
        s.offline = s.offline.filter((r) => r.z !== cmd.zone);
        if (!cmd.online) s.offline.push({ z: cmd.zone, until: s.tick + OUTAGE_TICKS });
        this.dark[cmd.zone] = cmd.online ? 0 : 1; this.control = true;
        return { ok: true, affected: s.devices.filter((d) => this.city.nodeZone[d.node] === cmd.zone).length };
      }
      case "faults.set": {
        if (!O) return deny;
        const ok = (v: number) => Number.isInteger(v) && v >= 0 && v <= 400;
        if (!ok(cmd.dup) || !ok(cmd.delay) || !ok(cmd.corrupt)) return fail("invalid", "Rates must be between 0 and 40%.");
        s.faults.dup = cmd.dup; s.faults.delay = cmd.delay; s.faults.corrupt = cmd.corrupt; this.control = true;
        return { ok: true };
      }
      case "burst.start": if (!O) return deny; s.faults.burst = s.tick + BURST_TICKS; return { ok: true };
      case "worker.set": {
        if (!O) return deny;
        if (!s.dispatch.workers.some((w) => w.id === cmd.worker)) return fail("not_found", "That worker doesn't exist.");
        if (cmd.running) L.startWorker(s.dispatch, cmd.worker); else L.stopWorker(s.dispatch, cmd.worker, s.tick);
        return { ok: true };
      }
      default: return fail("invalid", "Unknown command.");
    }
  }

  private weather(zone: number, on: boolean): number {
    this.rainy[zone] = on ? 1 : 0; this.control = true; this.s.dirty = "rain";
    for (let e = 0; e < this.g.m; e++) if (this.g.zone[e] === zone) this.router.setCost(e, this.costNow(e));
    return this.s.devices.filter((d) => this.city.nodeZone[d.node] === zone).length;
  }

  private expire() {
    const s = this.s;
    for (const r of s.rain.filter((x) => x.until <= s.tick)) { s.rain = s.rain.filter((x) => x !== r); this.weather(r.z, false); }
    for (const r of s.offline.filter((x) => x.until <= s.tick)) { s.offline = s.offline.filter((x) => x !== r); this.dark[r.z] = 0; this.control = true; }
  }

  nearestNode(x: number, y: number): number {
    const p = this.city.nodes; let b = 0, bd = Infinity;
    for (let i = 0; i < this.g.n; i++) { const dx = p[i * 2]! - x, dy = p[i * 2 + 1]! - y, d = dx * dx + dy * dy; if (d < bd) { bd = d; b = i; } }
    return b;
  }

  // ---------------------------------------------------------------- demand
  private demand() {
    const s = this.s, r = s.rDemand, n = this.g.n, p = this.city.nodes;
    const inView = (v: number) => p[v * 2]! > 2000 && p[v * 2 + 1]! > 2000 && p[v * 2 + 1]! < this.city.height - 2000;
    const pick = (zone: number) => {
      let v = below(r, n);
      for (let i = 0; i < 40 && !(inView(v) && (zone < 0 || this.city.nodeZone[v] === zone)); i++) v = below(r, n);
      return v;
    };
    if (chance(r, s.demand)) { const v = pick(-1); this.create(v, "", below(r, 3)); }
    for (const w of s.rain) if (chance(r, 110)) { const v = pick(w.z); this.create(v, "", below(r, 3)); }
  }

  /** rank < 0 takes the quickest store; otherwise the rank-th quickest. */
  private create(drop: number, owner: string, rank: number): number {
    const s = this.s, near: [number, number][] = this.city.stores.map((_, i) => [this.router.table(i)[drop]!, i]);
    near.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const [leg, store] = near[Math.max(0, rank)]!;
    if (leg >= INF) return 0;
    const id = s.nextOrder++, now = this.now, ready = now + 90_000 + (id % 7) * 30_000;
    // Promise: a fixed allowance for finding a rider and handing over, plus the ride with some room.
    const promise = idiv(now + 400_000 + idiv(leg * 12, 10) + 59_999, 60_000) * 60_000;
    s.counters.placed++;
    this.ingest({ ...blank(), k: K.PLACED, o: id, t: now, store, drop, ready, promise, owner }, id);
    return id;
  }

  // ---------------------------------------------------------------- riders (the outside world)
  private startLeg(d: Device, target: number) {
    d.path = this.router.route(d.node, target)?.edges ?? [];
  }
  private target(d: Device): number {
    if (d.stage === STAGE.TO_STORE && d.next) return this.city.stores[d.next.store]!.node;
    if (d.stage === STAGE.TO_DROP && d.carry) return d.carry.drop;
    return -1;
  }

  /** Riders in contact get new directions; riders out of contact find out at the barrier. */
  private replan(edge: number | null): number {
    let n = 0;
    for (const d of this.s.devices) {
      if (this.dark[this.city.nodeZone[d.node]!]) continue;
      const t = this.target(d);
      if (edge !== null ? !d.path.includes(edge) : t < 0) continue;
      if (t < 0) { d.path = []; n++; continue; }
      const before = d.path.join();
      this.startLeg(d, t);
      if (d.path.join() !== before) n++;
    }
    return n;
  }

  private emit(d: Device, k: number, o: number, eta = 0) {
    const s = this.s, p = this.city.nodes;
    let x = p[d.node * 2]!, y = p[d.node * 2 + 1]!;
    if (d.edge >= 0) {
      const fx = p[d.from * 2]!, fy = p[d.from * 2 + 1]!, b = this.g.base[d.edge]!;
      x = fx + idiv((x - fx) * d.prog, b); y = fy + idiv((y - fy) * d.prog, b);
    }
    const ev: Ev = { ...blank(), k, c: d.id, o, n: d.node, x, y, st: d.stage, eta, t: this.now };
    if (k === K.PING) ev.seq = ++d.seq;
    if (d.offline) {
      // Out of contact: keep every job event, and one position in five.
      if (k !== K.PING || d.seq % 5 === 0) d.outbox.push(ev);
      return;
    }
    if (k === K.PING && chance(s.rNet, s.faults.corrupt)) ev.n = -1;
    const due = chance(s.rNet, s.faults.delay) ? s.tick + 3 + below(s.rNet, 6) : s.tick;
    s.net.push({ due, ev });
    if (chance(s.rNet, s.faults.dup)) s.net.push({ due: due + below(s.rNet, 3), ev: { ...ev } });
  }

  private device(d: Device) {
    const s = this.s, g = this.g;
    const dark = this.dark[this.city.nodeZone[d.node]!] === 1;
    if (d.offline && !dark) {
      d.offline = false;
      for (const ev of d.outbox) s.net.push({ due: s.tick, ev });
      d.outbox = [];
    }
    d.offline = dark;
    if (!dark && d.inbox.length) {
      for (const m of d.inbox) {
        if (m.on) { d.next = m.job; if (!d.carry) { d.stage = STAGE.TO_STORE; d.wait = 0; this.startLeg(d, this.city.stores[m.job.store]!.node); } }
        else if (d.next?.o === m.job.o) { d.next = null; if (!d.carry) { d.stage = STAGE.IDLE; d.wait = 0; d.path = []; d.idle = 0; } }
      }
      d.inbox = [];
    }
    let budget = TICK_MS;
    for (let guard = 0; budget > 0 && guard < 60; guard++) {
      if (d.edge >= 0) {
        const wet = this.rainy[g.zone[d.edge]!] === 1, rem = g.base[d.edge]! - d.prog;
        const need = wet ? idiv(rem * 16 + 9, 10) : rem;
        if (need > budget) { d.prog += wet ? idiv(budget * 10, 16) : budget; budget = 0; break; }
        budget -= need; d.edge = -1; d.prog = 0; d.from = d.node;
        continue;
      }
      if (d.wait > 0) {
        const use = Math.min(d.wait, budget); d.wait -= use; budget -= use;
        if (d.wait > 0) break;
        if (d.stage === STAGE.AT_STORE && d.next) {
          const job = d.next; d.next = null;
          if (s.taken[job.o]) { d.stage = STAGE.IDLE; d.idle = 0; this.emit(d, K.GONE, job.o); }
          else { s.taken[job.o] = d.id; d.carry = job; d.stage = STAGE.TO_DROP; this.startLeg(d, job.drop); this.emit(d, K.PICKED, job.o, this.legLeft(d)); }
        } else if (d.stage === STAGE.AT_DOOR && d.carry) {
          const o = d.carry.o; d.carry = null; d.stage = STAGE.IDLE; d.idle = 0;
          this.emit(d, K.DELIVERED, o);
          if (d.next) { d.stage = STAGE.TO_STORE; this.startLeg(d, this.city.stores[d.next.store]!.node); }
        }
        continue;
      }
      if (d.path.length) {
        const e = d.path[0]!;
        if (g.cost[e]! >= INF) {
          const t = this.target(d); d.path = [];
          if (t >= 0) this.startLeg(d, t);
          if (!d.path.length) break;
          continue;
        }
        d.path.shift(); d.edge = e; d.prog = 0; d.from = d.node; d.node = g.a[e] === d.node ? g.b[e]! : g.a[e]!;
        continue;
      }
      const t = this.target(d);
      if (t >= 0 && t !== d.node) { // no way through right now: keep trying
        if (s.tick % 5 === 0) this.startLeg(d, t);
        if (!d.path.length) break;
        continue;
      }
      if (d.stage === STAGE.TO_STORE && d.next) { d.stage = STAGE.AT_STORE; d.wait = Math.max(0, d.next.ready - this.now) + HANDOVER; continue; }
      if (d.stage === STAGE.TO_DROP) { d.stage = STAGE.AT_DOOR; d.wait = DOORSTEP; continue; }
      if (++d.idle === 45 && !this.city.stores.some((x) => x.node === d.node)) {
        // Riders with nothing to do drift back towards one of the closer stores.
        const near: [number, number][] = this.city.stores.map((_, i) => [this.router.table(i)[d.node]!, i]);
        near.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        this.startLeg(d, this.city.stores[near[below(s.rDevice, 4)]![1]]!.node);
      }
      break;
    }
    const copies = s.tick < s.faults.burst ? 3 : (s.tick + d.id) % PING_EVERY === 0 ? 1 : 0;
    for (let i = 0; i < copies; i++) this.emit(d, K.PING, 0, this.legLeft(d));
  }

  private legLeft(d: Device): number {
    let ms = d.wait;
    if (d.edge >= 0) { const rem = this.g.base[d.edge]! - d.prog; ms += this.rainy[this.g.zone[d.edge]!] ? idiv(rem * 16, 10) : rem; }
    for (const e of d.path) ms += this.g.cost[e]! >= INF ? this.g.base[e]! : this.g.cost[e]!;
    if (d.stage === STAGE.TO_DROP) ms += DOORSTEP;
    return ms;
  }

  // ---------------------------------------------------------------- gateway: network, backpressure, log
  private network() {
    const s = this.s, later: State["net"] = [];
    for (const m of s.net) if (m.due <= s.tick) this.ingest(m.ev, m.ev.k === K.PING ? m.ev.c : m.ev.o); else later.push(m);
    s.net = later;
    const lag = L.lag(s.log, s.dispatch);
    if (!s.conflating && lag > HIGH_WATER) s.conflating = true;
    else if (s.conflating && lag < LOW_WATER) s.conflating = false;
    // While the consumers are behind, positions wait here (newest per rider) and enter a few at a time.
    if (!s.conflating || lag < HIGH_WATER) {
      let n = 0;
      for (let i = 1; i < s.pending.length && (!s.conflating || n < ADMIT); i++) {
        const c = ((i + s.tick * ADMIT) % (s.pending.length - 1)) + 1, ev = s.pending[c];
        if (ev) { L.append(s.log, c, ev); s.pending[c] = null; n++; }
      }
    }
  }

  private ingest(ev: Ev, key: number) {
    const s = this.s; ev.at = this.clock();
    if (s.conflating && ev.k === K.PING) {
      const old = s.pending[ev.c];
      if (old) s.counters.shed++;
      if (!old || ev.seq > old.seq) s.pending[ev.c] = ev;
      return;
    }
    L.append(s.log, key, ev);
  }
  private record(k: number, o: number, c: number) { L.append(this.s.log, o, { ...blank(), k, o, c, t: this.now, at: this.clock() }); }

  // ---------------------------------------------------------------- consumers
  private apply(e: Ev) {
    const s = this.s, n = s.counters;
    n.applied++; this.meter.latency.add(this.clock() - e.at);
    if (e.k === K.DECIDED || e.k === K.CANCELLED) return;
    if (e.k === K.PLACED) {
      if (this.byId.has(e.o)) { n.dup++; return; }
      const o: Order = {
        id: e.o, store: e.store, drop: e.drop, placed: e.t, ready: e.ready, promise: e.promise, owner: e.owner,
        status: STATUS.WAITING, courier: 0, pinned: false, hold: false, eta: 0, risk: 0, done: 0,
      };
      s.orders.push(o); this.byId.set(o.id, o); this.estimate(o); this.touchedO.add(o.id);
      return;
    }
    const c = this.courier(e.c);
    if (!c || e.n < 0) { n.dead++; return; } // malformed: set aside and counted, never applied
    if (e.k === K.PING) {
      // Sliding 32-event window per rider: exact duplicates are dropped, stragglers are counted but can't move the rider back.
      const back = c.top - e.seq;
      if (back >= 0) {
        if (back < 32 && !((c.win >>> back) & 1)) { c.win = (c.win | (1 << back)) >>> 0; n.lateEv++; } else n.dup++;
        return;
      }
      c.win = -back >= 32 ? 1 : ((c.win << -back) | 1) >>> 0; c.top = e.seq;
      c.x = e.x; c.y = e.y; c.node = e.n; c.stage = e.st; c.etaAt = e.t + e.eta;
      const p = c.id % L.PARTITIONS; s.heard[p] = Math.max(s.heard[p]!, idiv(e.t, TICK_MS));
      this.seen(c, e.t); this.place(c);
      return;
    }
    const o = this.byId.get(e.o);
    if (!o) { n.dead++; return; }
    if (e.k === K.PICKED) {
      if (o.status >= STATUS.PICKED) { n.dup++; return; }
      if (o.courier !== c.id) {
        // Someone else was given this order while the real carrier was out of contact. The pickup is a fact, so it wins.
        const from = o.courier;
        if (from) this.unassign(o);
        n.conflicts++;
        this.decide({ o: o.id, c: c.id, from, kind: "corrected", why: "field", n: 0, ...this.facts(o, c), alt: 0, altBy: 0, near: 0, nearRide: 0, nearFor: 0 });
      }
      if (c.next && c.next !== o.id) { /* keeps the job queued behind this one */ } else c.next = 0;
      o.status = STATUS.PICKED; o.courier = c.id; o.hold = false; o.pinned = false;
      c.carry = o.id; if (e.t + e.eta > c.etaAt || c.stage !== STAGE.TO_DROP) c.etaAt = e.t + e.eta;
    } else if (e.k === K.DELIVERED) {
      if (o.status >= STATUS.DELIVERED) { n.dup++; return; }
      if (o.courier && o.courier !== c.id) this.unassign(o);
      if (c.next === o.id) c.next = 0;
      o.status = STATUS.DELIVERED; o.courier = c.id; o.done = e.t; o.eta = e.t; o.hold = false;
      if (c.carry === o.id) c.carry = 0;
      o.risk = e.t > o.promise ? RISK.LATE : RISK.OK;
      n.delivered++; n.doorMs += e.t - o.placed; if (e.t <= o.promise) n.onTime++;
    } else if (e.k === K.GONE) {
      if (c.next === o.id) c.next = 0;
      if (o.status === STATUS.ASSIGNED && o.courier === c.id) { o.status = STATUS.WAITING; o.courier = 0; o.hold = true; }
    }
    this.seen(c, e.t); this.place(c); this.touchedO.add(o.id);
  }

  /** Out of contact: others in the same partition have been heard from since, this rider hasn't, and no newer position is being held back. */
  private quiet(c: Courier) { return !this.s.pending[c.id] && this.s.heard[c.id % L.PARTITIONS]! - c.seen > LOST_AFTER; }
  private seen(c: Courier, t: number) {
    const tick = idiv(t, TICK_MS);
    if (tick > c.seen) c.seen = tick;
    if (c.lost && !this.quiet(c)) c.lost = false;
    this.touchedC.add(c.id);
  }

  private trail(e: Ev) {
    if (e.k === K.PING) return;
    const l = (this.s.trails[e.o] ??= []);
    if (!l.some((x) => x.k === e.k && x.t === e.t && x.c === e.c)) l.push({ t: e.t, k: e.k, c: e.c });
  }

  // ---------------------------------------------------------------- assignment
  private assign(o: Order, c: Courier) {
    o.courier = c.id; o.status = STATUS.ASSIGNED; c.next = o.id;
    this.s.devices[c.id - 1]!.inbox.push({ on: true, job: { o: o.id, store: o.store, drop: o.drop, ready: o.ready } });
    this.touchedO.add(o.id); this.touchedC.add(c.id);
  }
  private unassign(o: Order) {
    const c = this.courier(o.courier);
    if (c && c.next === o.id) {
      c.next = 0; this.touchedC.add(c.id);
      this.s.devices[c.id - 1]!.inbox.push({ on: false, job: { o: o.id, store: o.store, drop: o.drop, ready: o.ready } });
    }
    o.courier = 0; o.status = STATUS.WAITING; this.touchedO.add(o.id);
  }

  private facts(o: Order, c: Courier) {
    const freeIn = c.carry ? Math.max(0, c.etaAt - this.now) : 0;
    const ride = Math.min(3_600_000, this.router.table(o.store)[this.freeNode(c)]!);
    const pickup = Math.max(this.now + freeIn + ride, o.ready) + HANDOVER;
    const deliver = pickup + this.legMs(o) + DOORSTEP;
    return { freeIn, ride, slack: o.promise - deliver, wait: pickup - o.ready };
  }
  /** Riding time, plus food going cold, plus four times any lateness. */
  private price(f: { ride: number; slack: number; wait: number }, incumbent: boolean) {
    return f.ride + Math.max(0, f.wait) + 4 * Math.min(LATE_CAP, Math.max(0, -f.slack)) + (incumbent ? 0 : STICKY);
  }

  /** What the dispatcher sees while dragging: the best riders for one order. */
  candidates(o: Order, k: number) {
    const st = this.city.stores[o.store]!.node, p = this.city.nodes;
    return this.index.nearest(p[st * 2]!, p[st * 2 + 1]!, 24, (id) => id > 0 && !this.courier(id)!.lost)
      .map((id) => { const c = this.courier(id)!, f = this.facts(o, c); return { c: id, freeIn: f.freeIn, ride: f.ride, slack: f.slack, busy: c.next && c.next !== o.id ? c.next : 0, cost: this.price(f, o.courier === id) }; })
      .sort((a, b) => a.cost - b.cost || a.c - b.c).slice(0, k);
  }

  private batch(full: boolean, why: Trigger) {
    const s = this.s, t0 = this.clock();
    const rows = s.orders.filter((o) => !o.hold && (o.status === STATUS.WAITING || (full && o.status === STATUS.ASSIGNED && !o.pinned))).slice(0, BATCH_MAX);
    if (!rows.length) return;
    const inSet = new Set(rows.map((o) => o.id));
    const ok = (id: number) => {
      const c = s.couriers[id - 1]!;
      return !c.lost && (c.next === 0 || inSet.has(c.next)) && (!c.carry || c.etaAt - this.now <= HORIZON);
    };
    const p = this.city.nodes, colOf = new Map<number, number>(), cols: number[] = [], cands: number[][] = [];
    for (const o of rows) {
      const st = this.city.stores[o.store]!.node;
      const near = this.index.nearest(p[st * 2]!, p[st * 2 + 1]!, CANDIDATES, ok);
      if (o.courier && ok(o.courier) && !near.includes(o.courier)) near.push(o.courier);
      for (const id of near) if (!colOf.has(id)) { colOf.set(id, cols.length); cols.push(id); }
      cands.push(near);
    }
    // One extra column per order means "leave it waiting for now", so a full match always exists.
    const n = rows.length, w = cols.length, m = w + n, cost = new Float64Array(n * m).fill(FORBIDDEN);
    rows.forEach((o, i) => {
      for (const id of cands[i]!) cost[i * m + colOf.get(id)!] = this.price(this.facts(o, s.couriers[id - 1]!), o.courier === id);
      for (let j = w; j < m; j++) cost[i * m + j] = UNSERVED + Math.min(UNSERVED, this.now - o.placed);
    });
    const best = minCostMatch(n, m, cost), quick = greedyMatch(n, m, cost);
    const served = (a: Int32Array) => a.reduce((k, j) => k + (j < w ? 1 : 0), 0);
    const cB = totalCost(m, cost, best), cG = totalCost(m, cost, quick);
    s.counters.batches++;
    if (served(best) === served(quick)) {
      s.counters.cmpBatches++; s.counters.cmpGreedy += cG; s.counters.cmpMatch += cB; if (cB < cG) s.counters.cmpWins++;
    }
    const pick = s.policy === "match" ? best : quick, winner = new Map<number, number>();
    pick.forEach((j, i) => { if (j < w) winner.set(cols[j]!, rows[i]!.id); });
    // Read every fact before changing anything: the reasons must describe the world the match saw.
    const plan = rows.map((o, i) => {
      const id = pick[i]! < w ? cols[pick[i]!]! : 0;
      if (id === o.courier) return null;
      if (!id) return { o, id, from: o.courier, d: null };
      const f = this.facts(o, s.couriers[id - 1]!), mine = cost[i * m + pick[i]!]!;
      let alt = 0, altCost = 0, near = 0, nearRide = 0;
      for (const c of cands[i]!) {
        const v = cost[i * m + colOf.get(c)!]!, r = this.facts(o, s.couriers[c - 1]!), reach = r.freeIn + r.ride;
        if (c !== id && (!alt || v < altCost)) { alt = c; altCost = v; }
        if (!near || reach < nearRide) { near = c; nearRide = reach; }
      }
      return { o, id, from: o.courier, d: { n: cands[i]!.length, freeIn: f.freeIn, ride: f.ride, slack: f.slack, alt, altBy: alt ? altCost - mine : 0, near, nearRide, nearFor: near === id ? 0 : winner.get(near) ?? 0 } };
    });
    for (const x of plan) if (x?.from) this.unassign(x.o);
    for (const x of plan) {
      if (!x) continue;
      if (!x.d) { this.decide({ o: x.o.id, c: 0, from: x.from, kind: "waiting", why, n: 0, freeIn: 0, ride: 0, slack: 0, alt: 0, altBy: 0, near: 0, nearRide: 0, nearFor: 0 }); continue; }
      this.assign(x.o, s.couriers[x.id - 1]!);
      if (x.from) s.counters.moved++;
      this.decide({ o: x.o.id, c: x.id, from: x.from, kind: x.from ? "moved" : "assigned", why, ...x.d });
    }
    const us = this.clock() - t0;
    this.meter.batch.add(us);
    this.meter.last = { orders: n, riders: w, greedy: cG, match: cB, ms: us, changed: plan.filter(Boolean).length };
  }

  private decide(d: Omit<Decision, "id" | "t"> & { wait?: number }) {
    const s = this.s; delete d.wait;
    const x: Decision = { id: s.nextDecision++, t: this.now, o: d.o, c: d.c, from: d.from, kind: d.kind, why: d.why, n: d.n, freeIn: d.freeIn, ride: d.ride, slack: d.slack, alt: d.alt, altBy: d.altBy, near: d.near, nearRide: d.nearRide, nearFor: d.nearFor };
    s.decisions.push(x); if (s.decisions.length > 400) s.decisions.shift();
    this.newDec.push(x);
    if (d.c) this.record(K.DECIDED, d.o, d.c);
  }

  // ---------------------------------------------------------------- estimates and housekeeping
  private estimate(o: Order) {
    const c = this.courier(o.courier);
    let eta: number;
    if (o.status === STATUS.PICKED && c) eta = c.etaAt;
    else if (o.status === STATUS.ASSIGNED && c) eta = o.promise - this.facts(o, c).slack;
    else eta = Math.max(this.now + 240_000, o.ready) + HANDOVER + this.legMs(o) + DOORSTEP;
    if (eta < this.now) eta = this.now;
    const slack = o.promise - eta, risk = slack < 0 ? RISK.LATE : slack < 60_000 ? RISK.TIGHT : RISK.OK;
    if (risk !== o.risk || Math.abs(eta - o.eta) >= 10_000) { o.eta = eta; o.risk = risk; this.touchedO.add(o.id); }
  }
  private estimates() {
    for (const o of this.s.orders) if (o.status < STATUS.DELIVERED && (this.touchedO.has(o.id) || (this.s.tick + o.id) % 5 === 0)) this.estimate(o);
  }
  private cleanup() {
    const s = this.s;
    if (!s.orders.some((o) => o.done && this.now - o.done > GONE_AFTER * TICK_MS)) return;
    const keep: Order[] = [];
    for (const o of s.orders) {
      if (o.done && this.now - o.done > GONE_AFTER * TICK_MS) { s.archive.push(o); this.goneO.push(o.id); this.touchedO.delete(o.id); } else keep.push(o);
    }
    s.orders = keep;
    while (s.archive.length > 1200) {
      const o = s.archive.shift()!;
      this.byId.delete(o.id); delete s.trails[o.id]; delete s.taken[o.id];
    }
  }
}

function blank(): Ev { return { k: 0, c: 0, o: 0, seq: 0, n: 0, x: 0, y: 0, st: 0, eta: 0, t: 0, store: 0, drop: 0, ready: 0, promise: 0, owner: "", at: 0 }; }

export type { Job };
