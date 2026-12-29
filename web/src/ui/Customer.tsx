import { useEffect, useState } from "react";
import type { Track } from "../../../core/api.ts";
import { map } from "../actions.ts";
import { ApiError } from "../link.ts";
import { store, useStore } from "../store.ts";
import { address, clock, mins, storeName } from "../text.ts";
import { Credits, Icon, ThemeButton } from "./bits.tsx";
import { Dialog, How } from "./Dialogs.tsx";
import { MapView } from "./MapView.tsx";

function useInset() {
  const get = () => (innerWidth < 760 ? { l: 0, r: 0, t: 52, b: Math.round(innerHeight * 0.46) } : { l: 420, r: 0, t: 0, b: 0 }), [i, set] = useState(get);
  useEffect(() => { const f = () => set(get()); addEventListener("resize", f); return () => removeEventListener("resize", f); }, []); return i;
}
/** Keep the store, the rider and the door in view. */
function frame(t: Track, i: { l: number; r: number; t: number; b: number }) {
  const c = store.city, n = c.nodes, s = c.stores[t.store]!.node, xs = [n[s * 2]!, n[t.drop * 2]!], ys = [n[s * 2 + 1]!, n[t.drop * 2 + 1]!];
  if (t.rider && t.rider.x >= 0) { xs.push(t.rider.x); ys.push(t.rider.y); }
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  map.current?.goTo((x0 + x1) / 2, (y0 + y1) / 2, Math.min(0.055, (innerWidth - i.l - i.r) * 0.68 / Math.max(3000, x1 - x0), (innerHeight - i.t - i.b) * 0.62 / Math.max(3000, y1 - y0)));
}

export function Customer() {
  const s = useStore(), inset = useInset(), [busy, setBusy] = useState(false), [again, setAgain] = useState(false);
  const t = s.tracks[s.tracks.length - 1] ?? null, show = t && !(again && t.status >= 3) ? t : null;
  useEffect(() => { if (show) frame(show, inset); else map.current?.home(); }, [show?.id, show?.status, !!show?.rider && show.rider.x >= 0]);
  useEffect(() => { if (show && show.status < 3) setAgain(false); }, [show?.id]);
  const place = async () => { const p = map.current?.centre(); if (!p) return; setBusy(true); await s.send({ type: "order.place", x: Math.round(p.x), y: Math.round(p.y) }); setBusy(false); };
  return (
    <div className="customer">
      <MapView mode="customer" inset={inset} track={show} label="Map. Move it so the pin is on your door." />
      {!show && <div className="pin" style={{ left: `calc(50% + ${(inset.l - inset.r) / 2}px)`, top: `calc(50% + ${(inset.t - inset.b) / 2}px)` }} aria-hidden="true"><i /></div>}
      <div className="cust-top"><span className="mark-word">Fleetline</span><span className="grow" /><button className="icon" onClick={() => { s.dialog = "how"; s.bump(); }} aria-label="How this demo works"><Icon n="help" /></button><ThemeButton /><button className="who" onClick={s.signOut}><span>Customer</span><Icon n="out" size={16} /></button></div>
      <main className="card">
        {s.sync.state === "cut" && <p className="note" role="status">Connection lost. Trying again.</p>}
        {show ? <TrackCard t={show} cancel={() => void s.send({ type: "order.cancel", order: show.id })} again={() => setAgain(true)} /> : <>
          <h1>Where should we bring it?</h1><p>Move the map until the pin is on your door. The nearest store packs a sample basket and a rider is chosen in a few seconds.</p>
          <button className="wide primary" disabled={busy || s.sync.state !== "live"} onClick={() => void place()}>{busy ? "Placing your order…" : "Deliver here"}</button>
          <p className="fine">Sample order, no payment and no personal details. City time runs at {s.speed || 8}×.</p></>}
        <Credits />
      </main>
      <div className="toasts" aria-live="polite">{s.toasts.map((x) => <p key={x.id} className={x.bad ? "bad" : ""}>{x.text}</p>)}</div>
      {s.dialog === "how" && <How />}
    </div>
  );
}

function headline(t: Track, now: number): [string, string] {
  const left = Math.max(0, t.eta - now), first = t.rider?.name.split(" ")[0];
  if (t.status === 4) return ["Order cancelled", "Nothing was collected from the store."];
  if (t.status === 3) return ["Delivered", `At ${clock(t.done)}, ${t.done > t.promise ? `${mins(t.done - t.promise)} later than promised.` : "on time."}`];
  const when = left > 2_700_000 ? "Delayed by a road closure" : left < 60000 ? "Arriving now" : `${Math.round(left / 60000)} min away`;
  if (t.hold || t.rider?.lost) return [when, "Your rider is out of signal. We'll update this as soon as they're back."];
  if (t.status === 2) return [when, t.rider?.stage === 4 ? `${first} is at your door.` : `${first} has your order and is on the way.`];
  if (t.status === 1) return [when, t.rider!.elsewhere ? `${first} is finishing a delivery nearby, then collects yours.` : t.rider!.stage === 2 ? `${first} is at the store, collecting your order.` : `${first} is riding to the store.`];
  return [when, "Finding the best rider for you."];
}

export function TrackCard({ t, cancel, again }: { t: Track; cancel?: () => void; again?: () => void }) {
  const [a, b] = headline(t, t.now), c = store.city;
  const at = (k: number) => { const l = t.trail.filter((x) => x.k === k); return l.length ? clock(l[l.length - 1]!.t) : ""; }, late = t.risk === 2 && t.status < 3;
  const steps: [string, string, boolean][] = [["Ordered", clock(t.placed), true], ["Rider chosen", at(5), t.status >= 1], ["Collected", at(3), t.status >= 2 && t.status < 4], ["Delivered", at(4), t.status === 3]];
  return (
    <div className="track">
      <h1>{a}</h1><p>{b}</p>
      {t.status < 3 && <p className={`promise ${late ? "r2" : ""}`}>{late ? `Running late. ${t.eta - t.now > 2_700_000 ? "We will update the time when the road opens" : `Now expected at ${clock(t.eta)}`}, promised by ${clock(t.promise)}.` : `Expected ${clock(t.eta)}. Promised by ${clock(t.promise)}.`}</p>}
      {t.status < 4 && <ol className="steps">{steps.map(([n, w, d]) => <li key={n} data-done={d}><i />{n}<small>{d ? w : ""}</small></li>)}</ol>}
      <dl><div><dt>From</dt><dd>{storeName(c, t.store)}</dd></div><div><dt>To</dt><dd>{address(c, t.drop)}</dd></div>{t.rider && <div><dt>Rider</dt><dd>{t.rider.name}</dd></div>}<div><dt>Order</dt><dd>{t.id}</dd></div></dl>
      <div className="acts">{cancel && t.status < 2 && !t.hold && <button className="danger" onClick={cancel}>Cancel order</button>}{again && t.status >= 3 && <button className="primary" onClick={again}>Order again</button>}</div>
    </div>
  );
}
function useTrack(code: string) {
  const [t, setT] = useState<Track | null>(null), [gone, setGone] = useState("");
  useEffect(() => {
    let on = true; const get = () => store.link.request<Track>("GET", `/api/track/${encodeURIComponent(code)}`).then((x) => { if (on) { setT(x); setGone(""); } }, (e: unknown) => { if (on) setGone(e instanceof ApiError && e.status !== 404 ? "Can't reach the server. Trying again." : "This tracking link has expired."); });
    void get(); const i = setInterval(get, 1000); return () => { on = false; clearInterval(i); };
  }, [code]);
  return [t, gone] as const;
}
export function TrackOverlay({ code, close }: { code: string; close: () => void }) {
  const [t, gone] = useTrack(code), web = store.link.kind === "http", url = `${location.origin}${import.meta.env.BASE_URL}track/${code}`;
  return (
    <Dialog title="What the customer sees" close={close} className="phone">
      <header><span>What the customer sees</span><button className="icon" onClick={close} aria-label="Close"><Icon n="close" /></button></header>
      {t ? <TrackCard t={t} /> : gone ? <p className="empty">{gone}</p> : <div className="skeleton" />}
      <p className="fine">The rider's position is shared only while they are working on this order.{web ? "" : " In the server version this page has its own link to send."}</p>
      {web && <button className="wide" onClick={() => void navigator.clipboard.writeText(url).then(() => store.say("Tracking link copied."), () => store.say(url))}>Copy the tracking link</button>}
    </Dialog>
  );
}
export function TrackPage({ code }: { code: string }) {
  const [t, gone] = useTrack(code), inset = useInset();
  useEffect(() => { if (t) frame(t, inset); }, [t?.id, t?.status, !!t?.rider && t.rider.x >= 0]);
  return (
    <div className="customer"><MapView mode="customer" inset={inset} track={t} label="Your delivery on the map" />
      <div className="cust-top"><span className="mark-word">Fleetline</span><span className="grow" /><ThemeButton /></div>
      <main className="card">{t && !gone ? <TrackCard t={t} /> : gone ? <><h1>{gone}</h1><p>Links stay open for the last 1,200 orders of the city.</p><a className="button" href={import.meta.env.BASE_URL}>Go to Fleetline</a></> : <div className="skeleton" />}<Credits /></main></div>
  );
}
