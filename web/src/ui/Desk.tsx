import { useEffect, useState } from "react";
import { bridgesClosed, map, runStep } from "../actions.ts";
import { store, useStore, type Tool } from "../store.ts";
import { clock } from "../text.ts";
import { Credits, Icon, ThemeButton } from "./bits.tsx";
import { TrackOverlay } from "./Customer.tsx";
import { How, Palette } from "./Dialogs.tsx";
import { MapView } from "./MapView.tsx";
import { Decisions, Detail, Orders } from "./Panels.tsx";
import { Lab, Platform } from "./Platform.tsx";
import { Timeline } from "./Timeline.tsx";

const TOOLS: { id: Tool; icon: string; name: string; key: string; hint: string }[] = [
  { id: "select", icon: "select", name: "Select", key: "V", hint: "" },
  { id: "drop", icon: "drop", name: "Drop order", key: "O", hint: "Click the delivery address on the map." },
  { id: "road", icon: "road", name: "Close road", key: "C", hint: "Click a road to close it, or a closed one to reopen it. Bridges hurt most." },
  { id: "rain", icon: "rain", name: "Rain", key: "R", hint: "Click a zone. Rain slows its roads and brings more orders." },
  { id: "signal", icon: "signal", name: "Cut signal", key: "S", hint: "Click a zone. Riders there keep working but can't be heard." },
];
export const SPEEDS = [0, 1, 4, 8, 16];

function useWidth() { const [w, set] = useState(innerWidth); useEffect(() => { const f = () => set(innerWidth); addEventListener("resize", f); return () => removeEventListener("resize", f); }, []); return w; }

export function Desk() {
  const s = useStore(), w = useWidth(), small = w < 900, [sheet, setSheet] = useState<0 | 1 | 2>(1), [track, setTrack] = useState("");
  const ops = s.role === "ops", tools = ops ? TOOLS.filter((t) => t.id === "select" || t.id === "signal") : TOOLS;
  const side = w >= 1500 ? 400 : 356, sheetH = [118, Math.round(innerHeight * 0.44), Math.round(innerHeight * 0.82)][sheet]!;
  const inset = small ? { l: 0, r: 0, t: 52, b: Math.min(sheetH, Math.round(innerHeight * 0.44)) } : { l: 0, r: side, t: 48, b: 64 };
  const tool = (t: Tool) => { if (s.past) s.goLive(); s.tool = s.tool === t ? "select" : t; s.bump(); if (small && t !== "select") setSheet(0); };

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); store.dialog = store.dialog === "palette" ? "" : "palette"; store.bump(); return; }
      const t = e.target as HTMLElement; if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector("dialog[open]") || /INPUT|TEXTAREA|SELECT/.test(t.tagName)) return;
      if (e.key === "Escape") { if (store.tool !== "select") { store.tool = "select"; store.bump(); } else if (store.past) store.goLive(); return; }
      const x = tools.find((q) => q.key.toLowerCase() === e.key.toLowerCase()); if (x) { tool(x.id); return; }
      if (e.key === " " && !/BUTTON|A|SUMMARY/.test(t.tagName)) { e.preventDefault(); if (store.past) store.play(!store.playing); else void store.setSpeed(store.speed ? 0 : 8); }
      else if (e.key.toLowerCase() === "t") document.querySelector<HTMLButtonElement>('[title^="Day or night"]')?.click();
      else if (e.key === "?") { store.dialog = "how"; store.bump(); }
    };
    addEventListener("keydown", k); return () => removeEventListener("keydown", k);
  });
  useEffect(() => { if (s.pick && small && sheet === 0) setSheet(1); }, [s.pick]);

  const tabs: [string, string][] = ops ? [["platform", "Platform"], ["lab", "Compare"], ["decisions", "Decisions"]] : [["orders", "Orders"], ["decisions", "Decisions"], ["platform", "Platform"]];
  if (small) tabs.push(["replay", "Replay"]);
  const k = s.past ? s.pastKpi : s.kpi, active = TOOLS.find((t) => t.id === s.tool)!, mode = s.past ? "past" : s.sync.state;
  return (
    <div className="desk" data-small={small} style={{ "--side": `${side}px`, "--sheet": `${sheetH}px` } as React.CSSProperties}>
      <MapView mode="desk" inset={inset} label="City map. Arrow keys move, plus and minus zoom, Enter acts at the crosshair." />
      <header className="top">
        <span className="mark-word">Fleetline</span>
        <span className="clock" title="City time">{clock((s.past ?? s.live).v * 1000, true)}<small>{s.past ? "replay" : s.city.name}</small></span>
        <div className="seg" role="group" aria-label="City speed">{SPEEDS.map((v) => <button key={v} aria-pressed={s.speed === v} onClick={() => void s.setSpeed(v)} aria-label={v === 1 ? "Real time" : v ? `${v} times real time` : "Pause the city"}>{v ? `${v}×` : <Icon n="pause" size={14} />}</button>)}</div>
        <ul className="kpi">
          <li className={k.late ? "r2" : ""} title="Late now, or expected to be"><b>{k.late}</b> late</li><li className={k.tight ? "r1" : ""} title="Less than a minute to spare"><b>{k.tight}</b> tight</li><li><b>{k.waiting}</b> waiting</li><li className="wide-only"><b>{k.active}</b> open</li><li className="wide-only"><b>{k.idle}</b> free riders</li>
          {k.lost > 0 && <li className="r1"><b>{k.lost}</b> out of contact</li>}<li className="wide-only" title="Share of delivered orders that arrived by the promised time, since the city started"><b>{k.delivered ? ((100 * k.onTime) / k.delivered).toFixed(1) : "100"}%</b> on time</li>
        </ul>
        <span className="grow" />
        <button className="find" onClick={() => { s.dialog = "palette"; s.bump(); }}><Icon n="search" size={16} /><span>Find or do</span><kbd>Ctrl K</kbd></button>
        <button className="icon top-how" onClick={() => { s.dialog = "how"; s.bump(); }} aria-label="How this demo works" title="How this demo works (?)"><Icon n="help" /></button>
        <ThemeButton />
        <button className="who" onClick={s.signOut} title="Change role"><span>{ops ? "Ops lead" : "Dispatcher"}</span><Icon n="out" size={16} /></button>
      </header>
      <nav className="tools" aria-label="Map tools">{tools.map((t) => <button key={t.id} aria-pressed={s.tool === t.id && !s.past} onClick={() => tool(t.id)} title={`${t.name} (${t.key})`}><Icon n={t.icon} size={20} /><span>{t.name}</span></button>)}</nav>
      <div className="zoom"><button className="icon" onClick={() => map.current?.zoom(1.5)} aria-label="Zoom in"><Icon n="plus" /></button><button className="icon" onClick={() => map.current?.zoom(1 / 1.5)} aria-label="Zoom out"><Icon n="minus" /></button><button className="icon" onClick={() => map.current?.home()} aria-label="Show the whole city"><Icon n="fit" /></button></div>
      {(mode !== "live" || active.hint) && <p className={`banner ${mode}`} role="status">{mode === "past" ? <>Replay from {clock(s.past!.v * 1000, true)}. The live city is still running. <button onClick={s.goLive}>Back to live</button></> : mode === "cut" ? "Connection lost. Showing the last known picture and trying again." : mode === "connecting" ? "Connecting…" : active.hint}</p>}
      {!small && <Guide />}
      <aside className="side" aria-label="Details">
        {small && <button className="handle" onClick={() => setSheet(((sheet + 1) % 3) as 0 | 1 | 2)} aria-label={["Open the panel", "Make the panel taller", "Fold the panel"][sheet]}><i /></button>}
        {s.pick && !s.past ? <div className="scroll"><Detail onTrack={setTrack} /></div> : <>
          <div className="tabs" role="tablist">{tabs.map(([id, name]) => <button key={id} role="tab" aria-selected={s.tab === id} onClick={() => { s.tab = id; s.bump(); if (small && sheet === 0) setSheet(1); }}>{name}</button>)}</div>
          <div className="scroll" role="tabpanel">
            {small && s.tab === "orders" && <Guide />}
            {s.tab === "orders" ? <Orders /> : s.tab === "decisions" ? <Decisions /> : s.tab === "lab" ? <Lab /> : s.tab === "replay" ? <div className="replay-tab"><p className="why">Orders at risk over the last half hour of city time. Drag to see the city at any moment.</p><Timeline /></div> : <Platform />}
          </div></>}
        <Credits how={() => { s.dialog = "how"; s.bump(); }} />
      </aside>
      {!small && <Timeline />}
      <div className="toasts" aria-live="polite">{s.toasts.map((t) => <p key={t.id} className={t.bad ? "bad" : ""}>{t.text}</p>)}</div>
      {s.dialog === "how" && <How />}
      {s.dialog === "palette" && <Palette tools={tools} pickTool={tool} />}
      {track && <TrackOverlay code={track} close={() => setTrack("")} />}
    </div>
  );
}

const STEPS: { id: string; name: string; ops?: boolean }[] = [
  { id: "drop", name: "Drop an order in Old Exchange" }, { id: "road", name: "Close all five bridges" }, { id: "rain", name: "Start rain over the centre" }, { id: "signal", name: "Cut the signal in Assize" }, { id: "rewind", name: "Watch it again" },
];
const OPS_STEPS: { id: string; name: string; run: () => void }[] = [
  { id: "burst", name: "Send six times the traffic", run: () => { store.tab = "platform"; void store.send({ type: "burst.start" }).then((r) => { if (r) store.tick("burst", "Watch latency and lag climb. When 1,800 events are waiting, positions are held back until the workers catch up."); }); } },
  { id: "worker", name: "Stop worker 2", run: () => { store.tab = "platform"; void store.send({ type: "worker.set", worker: 2, running: false }).then((r) => { if (r) store.tick("worker", "After 8 seconds the other workers take its partitions and re-read what it hadn't confirmed."); }); } },
  { id: "cut", name: "Cut this screen's connection", run: () => { store.tab = "platform"; store.cut(5000); store.tick("cut", "In 5 seconds it reconnects and asks only for what it missed."); } },
  { id: "lab", name: "Compare two ways of assigning", run: () => { store.tab = "lab"; store.tick("lab", "Choose the conditions and run it. Nothing is prepared in advance."); } },
];

function Guide() {
  const s = useStore(), g = s.guide, ops = s.role === "ops", list = ops ? OPS_STEPS : STEPS, n = list.filter((x) => g.done.has(x.id)).length;
  if (!g.open) return <button className="guide-tab" onClick={() => { g.open = true; s.bump(); }}>Try it: {n} of {list.length}</button>;
  return (
    <section className="guide" aria-label="Things to try">
      <h3>{n === list.length ? "That's the tour" : "Put it under pressure"}<button className="icon" onClick={() => { g.open = false; s.bump(); }} aria-label="Close"><Icon n="close" size={14} /></button></h3>
      <ol>{list.map((x) => <li key={x.id} data-done={g.done.has(x.id)}><span>{x.name}</span><button onClick={() => (ops ? (x as (typeof OPS_STEPS)[number]).run() : runStep(x.id))} aria-label={`Do it: ${x.name}`}>{x.id === "road" && bridgesClosed() ? "Reopen" : g.done.has(x.id) ? "Again" : "Do it"}</button></li>)}</ol>
      {g.note && <p>{g.note}</p>}
    </section>
  );
}
