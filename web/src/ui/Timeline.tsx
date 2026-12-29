import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../store.ts";
import { clock } from "../text.ts";
import { Icon } from "./bits.tsx";

const MARK: Record<string, string> = { closure: "road", rain: "rain", outage: "signal" };

/** Orders at risk over the kept history. Drag anywhere to see the city at that moment. */
export function Timeline() {
  const s = useStore(), box = useRef<HTMLDivElement>(null), [w, setW] = useState(600), [hx, setHx] = useState<number | null>(null), H = 44;
  useEffect(() => { const r = new ResizeObserver(([e]) => setW(e!.contentRect.width)); r.observe(box.current!); return () => r.disconnect(); }, []);
  const to = s.live.v, from = Math.min(s.series[0]?.[0] ?? to, to - 60), span = Math.max(60, to - from), X = (v: number) => ((v - from) / span) * w, at = s.past?.v ?? to;
  const d = useMemo(() => {
    const l = s.series, top = Math.max(12, ...l.map((p) => p[2]! + p[3]!)), y = (v: number) => H - (v / top) * (H - 6);
    const area = (hi: (p: number[]) => number, lo: (p: number[]) => number) => l.length < 2 ? "" : `M${l.map((p) => `${X(p[0]!).toFixed(1)} ${y(hi(p)).toFixed(1)}`).join("L")}L${l.slice().reverse().map((p) => `${X(p[0]!).toFixed(1)} ${y(lo(p)).toFixed(1)}`).join("L")}Z`;
    return { late: area((p) => p[3]!, () => 0), tight: area((p) => p[2]! + p[3]!, (p) => p[3]!) };
  }, [to, w, s.series.length]);
  const near = (v: number) => s.series.reduce<number[] | null>((b, p) => (!b || Math.abs(p[0]! - v) < Math.abs(b[0]! - v) ? p : b), null), hp = hx === null ? null : near(from + (hx / w) * span);
  return (
    <div className="timeline" data-past={!!s.past}>
      <div className="tl-left">
        {s.past ? <><button className="icon" onClick={() => s.play(!s.playing)} aria-label={s.playing ? "Pause the replay" : "Play the replay"}><Icon n={s.playing ? "pause" : "play"} /></button><button className="live-btn" onClick={s.goLive}>Back to live</button></>
          : <button className="live-btn" onClick={() => { const v = Math.max(from, to - 180); void s.seek(v).then(() => s.play(true)); }}>Replay last 3 min</button>}
      </div>
      <div className="tl-strip" ref={box} onPointerMove={(e) => setHx(Math.max(0, Math.min(w, e.clientX - box.current!.getBoundingClientRect().left)))} onPointerLeave={() => setHx(null)}>
        <svg width={w} height={H} aria-hidden="true"><path d={d.tight} className="a-tight" /><path d={d.late} className="a-late" /></svg>
        {s.marks.filter((m) => m.v >= from).map((m, i) => <span key={i} className="mark" style={{ left: X(m.v) }} title={m.kind}><Icon n={MARK[m.kind] ?? "road"} size={13} /></span>)}
        <span className="head-line" style={{ left: X(at) }} />
        <input type="range" min={from} max={to} step="1" value={at} aria-label="Replay position" aria-valuetext={s.past ? clock(at * 1000, true) : "Live"}
          onChange={(e) => { const v = Number(e.target.value); if (v >= to - 2) s.goLive(); else { if (s.playing) s.play(false); void s.seek(v); } }} />
        {hp && hx !== null && <span className="tl-tip" style={{ left: Math.min(w - 90, Math.max(70, hx)) }}>{clock(hp[0]! * 1000)}: {hp[3]} late, {hp[2]} tight, {hp[1]} open</span>}
      </div>
      <div className="tl-key"><span><i className="k-late" />Late</span><span><i className="k-tight" />Tight</span></div>
    </div>
  );
}
