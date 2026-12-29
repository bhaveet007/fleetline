import { useEffect, useRef, useState, type PointerEvent } from "react";
import type { LabRow } from "../../../core/lab.ts";
import type { LabAsk, LabTell } from "../lab.worker.ts";
import { store, useStore } from "../store.ts";
import { plural } from "../text.ts";

const ms = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)} s` : v >= 10 ? `${v.toFixed(0)} ms` : v >= 0.1 ? `${v.toFixed(1)} ms` : "<0.1 ms");
const pct = (v: number) => `${(v * 100).toFixed(v > 0 && v < 0.01 ? 2 : 1)}%`;

export function Platform() {
  const s = useStore(), m = s.metrics, ops = s.role === "ops";
  if (!m) return <div className="skeleton" aria-label="Loading measurements" />;
  const worst = Math.max(1, ...m.partitions.map((p) => p.lag)), dead = m.workers.filter((w) => !w.alive).length;
  const say = m.conflating ? "Too much at once. Positions are being held back; orders still go through." : m.lag > 400 ? `Catching up: ${plural(m.lag, "event")} waiting.` : dead ? `${plural(dead, "worker")} stopped. The others have taken over.` : "Keeping up.";
  return (
    <div className="platform">
      <p className={`health ${m.conflating || m.lag > 400 ? "r1" : ""}`} role="status">{say}<small>{Math.round(m.eps).toLocaleString("en")} events a second, measured in {m.engine === "Go server" ? "the Go server" : "this browser"}</small></p>
      <section><h3>Event latency <small>gateway to dispatcher state</small></h3><Latency /></section>
      <section><h3>Consumer lag <small>events waiting, by partition</small></h3>
        <div className="lag" role="img" aria-label={`Total lag ${m.lag} events`}>{m.partitions.map((p, i) => <div key={i} title={`Partition ${i}: ${p.lag} waiting, ${p.owner ? `worker ${p.owner}` : "no worker"}`}><span className="bar"><i className={p.owner && m.workers[p.owner - 1]?.alive ? "" : "orphan"} style={{ height: `${Math.max(3, (100 * p.lag) / Math.max(40, worst))}%` }} /></span><small>{p.owner ? `W${p.owner}` : "none"}</small></div>)}</div>
        <div className="workers">{m.workers.map((w) => <button key={w.id} disabled={!ops} aria-pressed={w.alive} onClick={() => void store.send({ type: "worker.set", worker: w.id, running: !w.alive })}><b>Worker {w.id}</b><small>{w.alive ? "Running. Stop it" : "Stopped. Start it"}</small></button>)}</div>
      </section>
      <section><h3>Traffic and faults</h3>
        <button className="wide" disabled={!ops || m.burst > 0} onClick={() => void store.send({ type: "burst.start" })}>{m.burst > 0 ? `Six times the traffic, ${m.burst} s left` : "Send six times the traffic for 90 s"}</button>
        <Fault k="dup" label="Duplicated events" /><Fault k="delay" label="Late events" /><Fault k="corrupt" label="Broken positions" />
      </section>
      <section><h3>Measured now</h3>
        <table><tbody>
          <T a="Error rate, last minute" b={pct(m.errorRate)} c={`${m.dead} broken events, ${m.failed} refused requests`} />
          <T a="Latency P99" b={ms(m.latency[2])} c={`last ${m.samples.toLocaleString("en")} events`} />
          <T a="Engine step P95" b={ms(m.step[1])} c="one second of city time" />
          <T a="Matching round P95" b={ms(m.batch[1])} c={`last: ${plural(m.last.orders, "order")}, ${plural(m.last.riders, "rider")}`} />
          <T a="Duplicates ignored" b={m.counters.dup.toLocaleString("en")} /><T a="Late events" b={m.counters.lateEv.toLocaleString("en")} c="never move a rider backwards" />
          <T a="Positions merged" b={m.counters.shed.toLocaleString("en")} c={m.conflating ? `${m.pending} held now` : "only when overloaded"} />
          <T a="Read again after a crash" b={m.redelivered.toLocaleString("en")} c={plural(m.rebalances, "handover")} />
          <T a="Pickup conflicts settled" b={m.counters.conflicts.toLocaleString("en")} c="rider was out of contact" />
          <T a="Map" b={`${s.map.fps.toFixed(0)} fps`} c={`frame P95 ${s.map.p95.toFixed(1)} ms, drawing ${s.map.draw.toFixed(1)} ms`} />
          {s.roundTrip > 0 && <T a="Your last change" b={ms(s.roundTrip)} c="sent, applied and answered" />}
        </tbody></table>
      </section>
      <section><h3>This screen's connection</h3>
        <p className="fine">{s.sync.state === "cut" ? "Cut. The city carries on without us." : s.sync.mode === "resume" && s.sync.reconnects ? `Reconnected with ${plural(s.sync.caughtUp, "missed update")}, no full reload.` : `Loaded a full picture, then small updates.`} State compared with the server {plural(s.sync.checks, "time")}; {s.sync.mismatches || "no"} {s.sync.mismatches === 1 ? "difference" : "differences"}.</p>
        <button className="wide" disabled={s.sync.state !== "live"} onClick={() => store.cut(6000)}>Cut my connection for 6 s</button>
      </section>
    </div>
  );
}
const T = ({ a, b, c }: { a: string; b: string; c?: string }) => <tr><th scope="row">{a}{c && <small>{c}</small>}</th><td>{b}</td></tr>;

function Fault({ k, label }: { k: "dup" | "delay" | "corrupt"; label: string }) {
  const f = store.metrics!.faults, [v, setV] = useState<number | null>(null), at = v ?? f[k];
  const commit = () => { if (v === null) return; void store.send({ type: "faults.set", dup: f.dup, delay: f.delay, corrupt: f.corrupt, [k]: v }).then(() => setTimeout(() => setV(null), 1200)); };
  return <label className="slide"><span>{label}</span><input type="range" min="0" max="400" step={k === "corrupt" ? 1 : 10} value={at} disabled={store.role !== "ops"} onChange={(e) => setV(Number(e.target.value))} onPointerUp={commit} onKeyUp={commit} onBlur={commit} /><output>{(at / 10).toFixed(at % 10 ? 1 : 0)}%</output></label>;
}

/** Two percentiles of one measure on one axis, with a crosshair. */
function Latency() {
  const s = useStore(), box = useRef<HTMLDivElement>(null), [w, setW] = useState(320), [i, setI] = useState<number | null>(null), H = 120, L = s.lat;
  useEffect(() => { const r = new ResizeObserver(([e]) => setW(e!.contentRect.width)); r.observe(box.current!); return () => r.disconnect(); }, []);
  const top = Math.max(1, ...L.map((p) => p.p95)) * 1.15, x = (n: number) => w - 74 - (L.length - 1 - n) * ((w - 74) / 119), y = (v: number) => H - 8 - (v / top) * (H - 14);
  const path = (k: "p50" | "p95") => L.map((p, n) => `${n ? "L" : "M"}${x(n).toFixed(1)} ${y(p[k]).toFixed(1)}`).join(""), last = L[L.length - 1], h = i === null ? null : L[i];
  const move = (e: PointerEvent) => { const px = e.clientX - box.current!.getBoundingClientRect().left, n = Math.round(L.length - 1 - (w - 74 - px) / ((w - 74) / 119)); setI(n >= 0 && n < L.length ? n : null); };
  let y95 = last ? y(last.p95) : 0, y50 = last ? y(last.p50) : 0; if (y50 - y95 < 30) { y50 = Math.min(H - 14, y95 + 30); y95 = y50 - 30; }
  return (
    <div className="chart" ref={box} onPointerMove={move} onPointerLeave={() => setI(null)}>
      <svg width={w} height={H} role="img" aria-label={last ? `Latency now: P50 ${ms(last.p50)}, P95 ${ms(last.p95)}` : "No data yet"}>
        {[0, 0.5, 1].map((f) => <line key={f} x1="0" x2={w - 74} y1={y((top / 1.15) * f)} y2={y((top / 1.15) * f)} className="gridline" />)}
        <text x="0" y={y(top / 1.15) - 4}>{ms(top / 1.15)}</text>
        <path d={path("p50")} className="l50" /><path d={path("p95")} className="l95" />
        {h && i !== null && <><line x1={x(i)} x2={x(i)} y1="4" y2={H - 8} className="cross" /><circle cx={x(i)} cy={y(h.p95)} r="4" className="d95" /><circle cx={x(i)} cy={y(h.p50)} r="4" className="d50" /></>}
      </svg>
      {last && <><p className="end" style={{ top: y95 - 14 }}><b>{ms(last.p95)}</b><small>P95</small></p><p className="end p50" style={{ top: y50 - 14 }}><b>{ms(last.p50)}</b><small>P50</small></p></>}
      {h && i !== null && <div className="ctip" style={{ left: Math.min(w - 150, x(i) + 8) }}>{L.length - 1 - i} s ago<br />P95 {ms(h.p95)}<br />P50 {ms(h.p50)}<br />{plural(h.lag, "event")} waiting</div>}
    </div>
  );
}

const CASES = { normal: { label: "Normal evening", demand: 520, rain: false }, rain: { label: "Rain over two zones", demand: 520, rain: true }, busy: { label: "Busy evening and rain", demand: 600, rain: true } };
export function Lab() {
  const [rows, setRows] = useState<LabRow[]>([]), [p, setP] = useState<number | null>(null), [which, setWhich] = useState<keyof typeof CASES>("rain"), [end, setEnd] = useState(""), w = useRef<Worker | null>(null);
  useEffect(() => () => w.current?.terminate(), []);
  const seeds = [11, 12, 13], run = () => {
    w.current?.terminate(); setRows([]); setEnd(""); setP(0);
    const k = new Worker(new URL("../lab.worker.ts", import.meta.url), { type: "module" }); w.current = k;
    k.onmessage = (e: MessageEvent<LabTell>) => { const m = e.data; if ("row" in m) setRows((r) => [...r, m.row]); else if ("progress" in m) setP(m.progress); else { setP(null); setEnd("done" in m ? `Six hours of city time in ${m.seconds.toFixed(1)} s.` : "The comparison stopped. Try again."); k.terminate(); } };
    k.postMessage({ demand: CASES[which].demand, rain: CASES[which].rain, seeds } satisfies LabAsk);
  };
  const get = (seed: number, pol: string) => rows.find((r) => r.seed === seed && r.policy === pol), avg = (pol: string, f: (r: LabRow) => number) => { const l = rows.filter((r) => r.policy === pol); return l.length ? l.reduce((a, r) => a + f(r), 0) / l.length : 0; };
  const full = rows.length === 6, g = avg("greedy", (r) => r.onTimePct), b = avg("match", (r) => r.onTimePct), low = Math.min(90, ...rows.map((r) => r.onTimePct)), min = Math.floor(low / 10) * 10, X = (v: number) => `${((v - min) / (100 - min)) * 100}%`, m = store.metrics;
  return (
    <div className="lab">
      <p className="why">Is matching all orders at once better than sending the best free rider to each order in turn? Run the same hour both ways: same orders, same weather, same riders and same scoring.</p>
      <fieldset disabled={p !== null}><legend>Conditions</legend>{(Object.keys(CASES) as (keyof typeof CASES)[]).map((k) => <label key={k}><input type="radio" name="case" checked={which === k} onChange={() => { setWhich(k); setRows([]); setEnd(""); }} />{CASES[k].label}</label>)}</fieldset>
      <button className="wide primary" disabled={p !== null} onClick={run}>{p === null ? "Run the comparison" : `Running, ${Math.round(p * 100)}%`}</button>
      {rows.length > 0 && <section><h3>Orders on time <small>three different evenings</small></h3>
        <div className="legend"><span><i className="hollow" />One at a time</span><span><i />All at once</span></div>
        {seeds.map((sd, n) => { const a = get(sd, "greedy"), c = get(sd, "match"); return <div className="dots" key={sd}><span>Evening {n + 1}</span><div>{a && c && <u style={{ left: X(Math.min(a.onTimePct, c.onTimePct)), width: `${(Math.abs(c.onTimePct - a.onTimePct) / (100 - min)) * 100}%` }} />}{a && <i className="hollow" style={{ left: X(a.onTimePct) }} title={`One at a time: ${a.onTimePct.toFixed(1)}%`} />}{c && <i style={{ left: X(c.onTimePct) }} title={`All at once: ${c.onTimePct.toFixed(1)}%`} />}</div></div>; })}
        <div className="axis"><span>{min}%</span><span>100%</span></div>
        {full && <><p className="why">{Math.abs(b - g) < 1 ? "No real difference. With enough free riders, the simple rule is good enough." : b > g ? `Matching kept ${(b - g).toFixed(0)} more orders in every 100 on time.` : `The simple rule did better here by ${(g - b).toFixed(1)} points.`}</p>
          <table className="cmp"><thead><tr><th /><th scope="col">One at a time</th><th scope="col">All at once</th></tr></thead><tbody>
            <tr><th scope="row">On time</th><td>{g.toFixed(1)}%</td><td>{b.toFixed(1)}%</td></tr>
            <tr><th scope="row">Average door to door</th><td>{avg("greedy", (r) => r.doorMin).toFixed(1)} min</td><td>{avg("match", (r) => r.doorMin).toFixed(1)} min</td></tr>
            <tr><th scope="row">Slowest 5% over</th><td>{avg("greedy", (r) => r.p95Min).toFixed(1)} min</td><td>{avg("match", (r) => r.p95Min).toFixed(1)} min</td></tr>
            <tr><th scope="row">Still waiting at the end</th><td>{avg("greedy", (r) => r.waitingEnd).toFixed(0)}</td><td>{avg("match", (r) => r.waitingEnd).toFixed(0)}</td></tr>
          </tbody></table></>}
      </section>}
      {end && <p className="fine">{end} It ran in a separate worker in your browser.</p>}
      {m && m.counters.cmpBatches > 0 && <section><h3>In the live city</h3><p className="fine">Both rules are priced on every round. In {m.counters.cmpWins.toLocaleString("en")} of {m.counters.cmpBatches.toLocaleString("en")} rounds matching found a cheaper plan; in the rest they agreed. Total cost {((100 * (m.counters.cmpGreedy - m.counters.cmpMatch)) / m.counters.cmpGreedy).toFixed(1)}% lower.</p></section>}
    </div>
  );
}
