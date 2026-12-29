import type { City } from "./city.ts";
import { Engine, newState, HIGH_WATER } from "./engine.ts";
import * as L from "./log.ts";
import { STAGE, STATUS, type Command, type CommandResult, type Counters, type Decision, type Faults, type Order, type OrderView, type Role, type Session, type State, type Trail } from "./types.ts";
import { Feed, orderView } from "./view.ts";

// The contract shared by the Go server (HTTP + SSE) and the in-browser worker (messages).

export interface Request { method: "GET" | "POST"; path: string; token?: string; body?: unknown }
export interface Response { status: number; body: unknown }

export interface Track {
  code: string; now: number; id: number; status: number; hold: boolean; store: number; drop: number; placed: number; ready: number; promise: number; eta: number; risk: number; done: number;
  rider: { name: string; x: number; y: number; stage: number; elsewhere: boolean; lost: boolean } | null;
  path: number[]; trail: Trail[];
}
export interface OrderDetail { order: OrderView; code: string; decisions: Decision[]; trail: Trail[]; done: number }
export interface CourierDetail { id: number; name: string; seen: number; lost: boolean; stage: number; carry: number; next: number; etaAt: number; path: number[] }
export interface Candidate { c: number; freeIn: number; ride: number; slack: number; busy: number; cost: number }

export interface Metrics {
  tick: number; speed: number; engine: string;
  latency: [p50: number, p95: number, p99: number]; batch: [number, number]; step: [number, number]; samples: number;
  eps: number; errorRate: number; dead: number; failed: number;
  lag: number; timelineLag: number; partitions: { lag: number; owner: number }[]; workers: { id: number; alive: boolean }[];
  highWater: number; conflating: boolean; pending: number; burst: number; faults: Faults; rebalances: number; redelivered: number;
  counters: Counters; last: { orders: number; riders: number; greedy: number; match: number; ms: number; changed: number };
  streams: { open: number; resumed: number; snapshots: number };
}

export type Frame =
  | { type: "hello"; epoch: string; speed: number; mode: "snapshot" | "resume" | "track"; snapshot?: import("./types.ts").Snapshot; deltas?: import("./types.ts").Delta[] }
  | { type: "delta"; d: import("./types.ts").Delta }
  | { type: "metrics"; m: Metrics }
  | { type: "speed"; speed: number }
  | { type: "track"; v: number; orders: Track[] };

export const SPEEDS = [0, 1, 4, 8, 16];
const ROLES: Role[] = ["dispatcher", "ops", "customer"];
const err = (status: number, code: string, message: string): Response => ({ status, body: { error: { code, message } } });

interface Sub { session: Session; send: (f: Frame) => void }

export interface BackendOptions { epoch: string; sign: (text: string) => string; clock: () => number; engineName: string; warm?: number }

export class Backend {
  engine: Engine; feed: Feed; speed = 8;
  private o: BackendOptions; private subs = new Set<Sub>();
  private queue: { id: string; by: Session; cmd: Command; done: (r: CommandResult) => void }[] = [];
  private window: { at: number; applied: number; dead: number; cmds: number; cmdErr: number }[] = [];
  private streams = { resumed: 0, snapshots: 0 };

  constructor(city: City, state: State | null, o: BackendOptions) {
    this.o = o;
    this.engine = new Engine(city, state ?? newState(city, 7, { demand: 520 }), o.clock);
    // A new city starts mid-evening. The last ten minutes are recorded, so replay works from the first second.
    const warm = state ? 0 : o.warm ?? 0;
    for (let i = 0; i < warm - 600; i++) this.engine.step();
    this.feed = new Feed(this.engine);
    for (let i = Math.max(0, warm - 600); i < warm; i++) { this.engine.step(); this.feed.capture(); }
  }

  /** One engine step: run queued commands, publish the change to every stream. */
  advance() {
    const q = this.queue; this.queue = [];
    const res = this.engine.step(q);
    const d = this.feed.capture();
    q.forEach((c, i) => c.done(res[i]!));
    for (const s of this.subs) s.send(s.session.role === "customer" ? { type: "track", v: d.v, orders: this.tracks(s.session) } : { type: "delta", d });
  }

  /** Call about once a second. */
  report() {
    const m = this.metrics();
    for (const s of this.subs) if (s.session.role !== "customer") s.send({ type: "metrics", m });
  }

  subscribe(token: string, since: number, epoch: string, send: (f: Frame) => void): (() => void) | null {
    const session = this.session(token); if (!session) return null;
    const sub = { session, send }; const base = { type: "hello" as const, epoch: this.o.epoch, speed: this.speed };
    if (session.role === "customer") { send({ ...base, mode: "track" }); send({ type: "track", v: this.feed.live.v, orders: this.tracks(session) }); }
    else {
      const deltas = epoch === this.o.epoch ? this.feed.since(since) : null;
      if (deltas) { this.streams.resumed++; send({ ...base, mode: "resume", deltas }); }
      else { this.streams.snapshots++; send({ ...base, mode: "snapshot", snapshot: this.feed.now() }); }
      send({ type: "metrics", m: this.metrics() });
    }
    this.subs.add(sub);
    return () => { this.subs.delete(sub); };
  }

  private token(s: Session) { const t = `${s.role}.${s.sub}`; return `${t}.${this.o.sign(t)}`; }
  private session(token: string | undefined): Session | null {
    const [role, sub, sig] = (token ?? "").split(".");
    return role && sub && sig === this.o.sign(`${role}.${sub}`) && ROLES.includes(role as Role) ? { role: role as Role, sub } : null;
  }
  code(id: number) { return `${id}-${this.o.sign(`track.${id}`).slice(0, 10)}`; }

  async handle(r: Request): Promise<Response> {
    const url = new URL(r.path, "http://x"), p = url.pathname.split("/").slice(2), body = (r.body ?? {}) as Record<string, unknown>;
    const e = this.engine, num = (k: string) => Number(url.searchParams.get(k) ?? 0) | 0;
    if (r.method === "POST" && p[0] === "session") {
      const role = body["role"] as Role;
      if (!ROLES.includes(role)) return err(400, "invalid", "Choose a role.");
      const sub = `${role[0]}${this.o.sign(`${this.o.clock()}.${e.s.tick}.${Math.random()}`).slice(0, 10)}`;
      return { status: 200, body: { token: this.token({ role, sub }), role } };
    }
    if (p[0] === "city") return { status: 200, body: e.city };
    // Anonymous dots for the sign-in screen: no names, orders or ids.
    if (p[0] === "preview") return { status: 200, body: e.s.couriers.flatMap((c) => [c.x, c.y]) };
    if (p[0] === "track") { // the code itself is the permission
      const id = Number((p[1] ?? "").split("-")[0]), o = e.order(id);
      return o && p[1] === this.code(id) ? { status: 200, body: this.track(o) } : err(404, "not_found", "That tracking link has expired.");
    }
    const who = this.session(r.token);
    if (!who) return err(401, "signed_out", "Sign in again.");
    if (r.method === "POST" && p[0] === "commands") {
      const id = String(body["id"] ?? ""), cmd = body["cmd"] as Command | undefined;
      if (!id || id.length > 64 || !cmd || typeof cmd.type !== "string") return err(400, "invalid", "That request wasn't complete.");
      const res = await new Promise<CommandResult>((done) => {
        this.queue.push({ id, by: who, cmd, done });
        if (this.speed === 0) this.advance(); // paused: let one second pass so the change happens
      });
      return { status: res.ok ? 200 : res.code === "forbidden" ? 403 : 409, body: res.ok ? { ...res, ...(res.order ? { code: this.code(res.order) } : {}) } : { error: { code: res.code, message: res.message } } };
    }
    if (who.role === "customer") return err(403, "forbidden", "Your role can't see that.");
    if (r.method === "POST" && p[0] === "speed") {
      const v = body["speed"] as number;
      if (!SPEEDS.includes(v)) return err(400, "invalid", "That speed isn't available.");
      this.speed = v; for (const s of this.subs) s.send({ type: "speed", speed: v });
      return { status: 200, body: { speed: v } };
    }
    if (p[0] === "orders") {
      const o = e.order(Number(p[1])); if (!o) return err(404, "not_found", "That order is no longer on file.");
      if (p[2] === "candidates") return { status: 200, body: e.candidates(o, 8) };
      const d: OrderDetail = { order: orderView(o), code: this.code(o.id), decisions: e.s.decisions.filter((x) => x.o === o.id), trail: e.s.trails[o.id] ?? [], done: o.done };
      return { status: 200, body: d };
    }
    if (p[0] === "couriers") {
      const c = e.courier(Number(p[1])); if (!c) return err(404, "not_found", "That rider doesn't exist.");
      const d: CourierDetail = { id: c.id, name: e.city.couriers[c.id - 1]!, seen: c.seen, lost: c.lost, stage: c.stage, carry: c.carry, next: c.next, etaAt: c.etaAt, path: c.lost ? [] : this.pathOf(c.id) };
      return { status: 200, body: d };
    }
    if (p[0] === "replay") {
      if (p[1] === "index") return { status: 200, body: { from: this.feed.keys[0]!.v, to: this.feed.live.v, marks: this.feed.marks, series: this.feed.series() } };
      return { status: 200, body: this.feed.replay(num("from"), Math.min(240, Math.max(1, num("count") || 120))) };
    }
    if (p[0] === "metrics") return { status: 200, body: this.metrics() };
    return err(404, "not_found", "Nothing here.");
  }

  private pathOf(id: number): number[] {
    const d = this.engine.s.devices[id - 1]!, n = this.engine.city.nodes, g = this.engine.g, out: number[] = [n[d.node * 2]!, n[d.node * 2 + 1]!];
    let u = d.node;
    for (const e of d.path) { u = g.a[e] === u ? g.b[e]! : g.a[e]!; out.push(n[u * 2]!, n[u * 2 + 1]!); }
    return out;
  }

  /** What a customer may see: their own order, and the rider only while they are working on it. */
  track(o: Order): Track {
    const e = this.engine, c = o.courier && o.status < STATUS.DELIVERED ? e.courier(o.courier) : undefined;
    const elsewhere = !!c && c.carry !== 0 && c.carry !== o.id;
    const mine = !!c && !elsewhere;
    return {
      code: this.code(o.id), now: e.s.tick * 1000, id: o.id, status: o.status, hold: o.hold, store: o.store, drop: o.drop, placed: o.placed, ready: o.ready, promise: o.promise, eta: o.eta, risk: o.risk, done: o.done,
      rider: c ? { name: e.city.couriers[c.id - 1]!, x: mine ? c.x : -1, y: mine ? c.y : -1, stage: mine ? c.stage : STAGE.IDLE, elsewhere, lost: c.lost } : null,
      path: mine && !c.lost && o.status === STATUS.PICKED ? this.pathOf(c.id) : [], trail: e.s.trails[o.id] ?? [],
    };
  }
  private tracks(s: Session): Track[] {
    const mine = (o: Order) => o.owner === s.sub, e = this.engine.s;
    return [...e.archive.filter(mine).slice(-3), ...e.orders.filter(mine)].map((o) => this.track(o));
  }

  metrics(): Metrics {
    const s = this.engine.s, m = this.engine.meter, c = s.counters, at = this.o.clock();
    const last = this.window[this.window.length - 1];
    if (!last || at - last.at > 500) { this.window.push({ at, applied: c.applied, dead: c.dead, cmds: c.cmds, cmdErr: c.cmdErr }); if (this.window.length > 60) this.window.shift(); }
    const a = this.window[0]!, b = this.window[this.window.length - 1]!, r = this.window[Math.max(0, this.window.length - 4)]!;
    const all = b.applied - a.applied + b.cmds - a.cmds, bad = b.dead - a.dead + b.cmdErr - a.cmdErr;
    const [p50, p95, p99] = m.latency.quantiles([0.5, 0.95, 0.99]) as [number, number, number];
    return {
      tick: s.tick, speed: this.speed, engine: this.o.engineName, latency: [p50, p95, p99], batch: m.batch.quantiles([0.5, 0.95]) as [number, number], step: m.step.quantiles([0.5, 0.95]) as [number, number], samples: m.latency.count,
      eps: b.at > r.at ? ((b.applied - r.applied) * 1000) / (b.at - r.at) : 0, errorRate: all ? bad / all : 0, dead: b.dead - a.dead, failed: b.cmdErr - a.cmdErr,
      lag: L.lag(s.log, s.dispatch), timelineLag: L.lag(s.log, s.timeline), partitions: s.log.parts.map((_, i) => ({ lag: L.lagOf(s.log, s.dispatch, i), owner: s.dispatch.owner[i]! })),
      workers: s.dispatch.workers.map((w) => ({ id: w.id, alive: w.alive })), highWater: HIGH_WATER, conflating: s.conflating, pending: s.pending.reduce((n, x) => n + (x ? 1 : 0), 0),
      burst: Math.max(0, s.faults.burst - s.tick), faults: { ...s.faults }, rebalances: s.dispatch.rebalances, redelivered: s.dispatch.redelivered,
      counters: { ...c }, last: { ...m.last }, streams: { open: this.subs.size, ...this.streams },
    };
  }
}
