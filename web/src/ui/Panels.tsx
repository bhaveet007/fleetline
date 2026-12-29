import { useEffect, useRef, useState, type PointerEvent } from "react";
import type { Candidate } from "../../../core/api.ts";
import type { OrderView } from "../../../core/types.ts";
import { assign, cancel, map, release } from "../actions.ts";
import { store, useStore } from "../store.ts";
import { address, blocked, clock, decisionTitle, explain, gap, mins, plural, riderName, spare, statusText, storeName } from "../text.ts";
import { Icon, Risk } from "./bits.tsx";

const rank = (o: OrderView) => (o.s === 0 ? 1.5 : 0) + o.k;

export function Orders() {
  const s = useStore(), live = [...s.view.orders.values()].filter((o) => o.s < 3);
  const urgent = live.filter((o) => rank(o) >= 1).sort((a, b) => a.p - a.e - (b.p - b.e)), fine = live.filter((o) => rank(o) < 1).sort((a, b) => a.p - b.p);
  if (!live.length) return <p className="empty">No open orders. Use “Drop order” to place one on the map.</p>;
  return (
    <>
      <h3>Needs attention <i>{urgent.length}</i></h3>
      {urgent.length ? <ul className="rows">{urgent.slice(0, 40).map((o) => <Row key={o.id} o={o} />)}</ul> : <p className="empty">Every order is on time.</p>}
      <h3>On time <i>{fine.length}</i></h3>
      <ul className="rows">{fine.slice(0, 30).map((o) => <Row key={o.id} o={o} />)}</ul>
      {fine.length > 30 && <p className="empty">{fine.length - 30} more, due later.</p>}
    </>
  );
}

function Row({ o }: { o: OrderView }) {
  const c = store.city, can = store.role === "dispatcher" && !store.past && o.s < 2 && !o.h, slack = o.p - o.e;
  const grip = {
    onPointerDown: (e: PointerEvent<HTMLElement>) => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); map.current?.beginDrag(o.id, -999, -999); },
    onPointerMove: (e: PointerEvent<HTMLElement>) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) map.current?.outsideMove(e.clientX, e.clientY); },
    onPointerUp: () => map.current?.outsideEnd(true), onPointerCancel: () => map.current?.outsideEnd(false),
  };
  return (
    <li className="row">
      <button onClick={() => { store.select({ kind: "order", id: o.id }); map.current?.goToNode(o.d); }}>
        <Risk k={o.k} /><span className="num">{o.id}</span>
        <span className="mid"><b>{storeName(c, o.st)}</b><small>{o.c ? riderName(c, o.c) : o.h ? "Rider out of contact" : "No rider yet"} · {c.zones[c.nodeZone[o.d]!]!.name}</small></span>
        <span className={`slack r${o.k}`}>{blocked(slack) ? "Cut off" : gap(slack)}<small>{blocked(slack) ? "no open road" : slack < 0 ? "late" : "to spare"}</small></span>
      </button>
      {can ? <span className="grip" {...grip} title="Drag onto a rider"><Icon n="grip" /></span> : store.role === "dispatcher" && <span className="grip off" title="Already collected" />}
    </li>
  );
}

export function Decisions() {
  const s = useStore(), c = s.city;
  if (!s.decisions.length) return <p className="empty">Decisions appear here as the engine makes them.</p>;
  return (
    <ul className="feed">{s.decisions.slice(0, 60).map((d) => {
      const o = s.live.orders.get(d.o);
      return (
        <li key={d.id}><button onClick={() => { s.tab = "orders"; s.select({ kind: "order", id: d.o }); if (o) map.current?.goToNode(o.d); }}>
          <span className="when">{clock(d.t, true)}</span><b className={d.kind}>{decisionTitle(c, d)}</b><p>{explain(c, d, o ? storeName(c, o.st) : "the store")}</p>
        </button></li>
      );
    })}</ul>
  );
}

const Back = ({ to }: { to: string }) => <button className="back" onClick={() => store.select(null)}><Icon n="back" size={16} />{to}</button>;

export function Detail({ onTrack }: { onTrack: (code: string) => void }) {
  const s = useStore(), p = s.pick!, back = s.role === "ops" ? "Close" : "All orders";
  useEffect(() => { const t = setInterval(() => void store.refresh(), 1000); return () => clearInterval(t); }, [p]);
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === "Escape" && !document.querySelector("dialog[open]")) store.select(null); }; addEventListener("keydown", k); return () => removeEventListener("keydown", k); }, []);
  if (s.missing) return <div className="detail"><Back to={back} /><p className="empty">This record is no longer kept. The city holds the last 1,200 finished orders.</p></div>;
  return <div className="detail"><Back to={back} />{p.kind === "order" ? <OrderCard onTrack={onTrack} /> : <RiderCard />}</div>;
}

function OrderCard({ onTrack }: { onTrack: (code: string) => void }) {
  const s = useStore(), c = s.city, d = s.order;
  if (!d) return <div className="skeleton" aria-label="Loading order" />;
  const o = d.order, open = o.s < 3, last = d.decisions[d.decisions.length - 1], can = s.role === "dispatcher" && !s.past;
  return (
    <>
      <header className="head"><h2>Order {o.id}</h2><p>{statusText(o)}</p></header>
      {open && <p className={`verdict r${o.k}`}><Risk k={o.k} />{spare(o.p - o.e)}<small>{blocked(o.p - o.e) ? "" : `Expected ${clock(o.e)}, `}promised {clock(o.p)}</small></p>}
      {o.s === 3 && <p className={`verdict r${o.k}`}><Risk k={o.k} />{o.k === 2 ? `Delivered ${mins(d.done - o.p)} late` : "Delivered on time"}<small>At {clock(d.done)}, promised {clock(o.p)}</small></p>}
      <dl>
        <div><dt>From</dt><dd>{storeName(c, o.st)}</dd></div><div><dt>To</dt><dd>{address(c, o.d)}</dd></div>
        <div><dt>Placed</dt><dd>{clock(o.t)}</dd></div><div><dt>Packed</dt><dd>{clock(o.r)}</dd></div>
        <div><dt>Rider</dt><dd>{o.c ? <button className="link" onClick={() => s.select({ kind: "rider", id: o.c })}>{riderName(c, o.c)}</button> : "None yet"}{o.n ? " (set by a dispatcher)" : ""}</dd></div>
      </dl>
      {last && <section><h3>Why this rider</h3><p className="why">{explain(c, last, storeName(c, o.st))}</p>
        {last.alt > 0 && last.altBy > 0 && <p className="fine">{plural(last.n, "rider")} considered. Next best: {riderName(c, last.alt)}, {(last.altBy / 60000).toFixed(1)} points behind. A point is a minute of riding or waiting; lateness counts four times.</p>}
        {d.decisions.length > 1 && <details><summary>{plural(d.decisions.length - 1, "earlier decision")}</summary><ul className="feed small">{d.decisions.slice(0, -1).reverse().map((x) => <li key={x.id}><span className="when">{clock(x.t, true)}</span><b>{decisionTitle(c, x)}</b><p>{explain(c, x, storeName(c, o.st))}</p></li>)}</ul></details>}
      </section>}
      {can && o.s < 2 && !o.h && <GiveTo key={o.id} id={o.id} />}
      <div className="acts">
        {can && o.n === 1 && o.s === 1 && <button onClick={() => void release(o.id)}>Let the engine decide</button>}
        <button onClick={() => onTrack(d.code)}>See what the customer sees</button>
        {can && o.s < 2 && !o.h && <button className="danger" onClick={() => void cancel(o.id)}>Cancel order</button>}
      </div>
    </>
  );
}

function GiveTo({ id }: { id: number }) {
  const [list, setList] = useState<Candidate[] | null>(null), c = store.city;
  useEffect(() => {
    let on = true; const get = () => store.request<Candidate[]>("GET", `/api/orders/${id}/candidates`).then((x) => { if (on) setList(x); }, () => { if (on) setList((l) => l ?? []); });
    void get(); const t = setInterval(get, 2000); return () => { on = false; clearInterval(t); };
  }, [id]);
  const now = store.live.orders.get(id)?.c;
  return (
    <section><h3>Give it to someone else</h3>
      {!list ? <div className="skeleton" /> : !list.length ? <p className="empty">No rider in contact nearby.</p> :
        <ul className="give">{list.filter((x) => x.c !== now).slice(0, 5).map((x) => (
          <li key={x.c}><span><b>{riderName(c, x.c)}</b><small>{x.busy ? `Would drop order ${x.busy}` : x.freeIn > 30000 ? `Free in ${mins(x.freeIn)}` : "Free now"}, {mins(x.ride)} away</small></span><span className={x.slack < 0 ? "r2" : ""}>{spare(x.slack)}</span><button onClick={() => void assign(id, x.c)} aria-label={`Give order ${id} to ${riderName(c, x.c)}`}>Give</button></li>
        ))}</ul>}
    </section>
  );
}

function RiderCard() {
  const s = useStore(), r = s.rider, [follow, setFollow] = useState(false), id = s.pick!.id, was = useRef(id);
  useEffect(() => { if (was.current !== id) { was.current = id; setFollow(false); } map.current?.setFollow(follow ? id : 0); return () => map.current?.setFollow(0); }, [follow, id]);
  if (!r || r.id !== id) return <div className="skeleton" aria-label="Loading rider" />;
  const link = (o: number) => (o ? <button className="link" onClick={() => s.select({ kind: "order", id: o })}>Order {o}</button> : "None");
  return (
    <>
      <header className="head"><h2>{r.name}</h2><p>{r.lost ? "Out of contact" : ["Free", "Riding to the store", "At the store", "Riding to the customer", "At the door"][r.stage]}</p></header>
      {r.lost && <p className="note">Shown at the last place we heard from. If they collect an order while out of contact, the engine finds out when the signal returns and corrects the plan.</p>}
      <dl>
        <div><dt>Carrying</dt><dd>{link(r.carry)}</dd></div><div><dt>Next</dt><dd>{link(r.next)}</dd></div>
        {r.stage > 0 && <div><dt>This leg ends</dt><dd>{clock(r.etaAt)}</dd></div>}
        <div><dt>Last heard</dt><dd>{clock(r.seen * 1000, true)}</dd></div>
      </dl>
      <div className="acts"><button aria-pressed={follow} onClick={() => { if (!follow) { const v = s.live.couriers.get(id); if (v) map.current?.goTo(v[1], v[2], 0.05); } setFollow(!follow); }}>{follow ? "Stop following" : "Follow on the map"}</button></div>
    </>
  );
}
