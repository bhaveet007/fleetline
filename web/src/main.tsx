import "@fontsource/barlow-semi-condensed/latin-400.css";
import "@fontsource/barlow-semi-condensed/latin-500.css";
import "@fontsource/barlow-semi-condensed/latin-600.css";
import "./styles.css";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { backendKind } from "./link.ts";
import { store, useStore } from "./store.ts";
import { Customer, TrackPage } from "./ui/Customer.tsx";
import { Desk } from "./ui/Desk.tsx";
import { SignIn } from "./ui/SignIn.tsx";

function App() {
  const s = useStore(), code = /^\/track\/([\w-]+)$/.exec(location.pathname)?.[1];
  useEffect(() => { document.title = s.role === "dispatcher" ? `${s.kpi.late ? `${s.kpi.late} late · ` : ""}Fleetline` : "Fleetline: live dispatch for delivery fleets"; });
  if (s.phase === "boot") return <div className="splash" role="status"><span className="mark-word">Fleetline</span><p>Waking up the city…</p></div>;
  if (s.phase === "elsewhere") return <div className="splash"><span className="mark-word">Fleetline</span><p>The city is open in another tab. Only one tab can run it at a time.</p><button className="primary" onClick={() => claim(true)}>Use it here</button></div>;
  if (s.phase === "fatal") return <div className="splash" role="alert"><span className="mark-word">Fleetline</span><p>{s.fatal}</p><button className="primary" onClick={() => location.reload()}>Try again</button></div>;
  if (code) return <TrackPage code={code} />;
  return !s.role ? <SignIn /> : s.role === "customer" ? <Customer /> : <Desk key={s.role} />;
}

/** The in-browser city has one owner at a time, or two tabs would save over each other. */
function claim(steal = false) {
  if (backendKind() === "http" || !navigator.locks) { void store.start(); return; }
  navigator.locks.request("fleetline-city", steal ? { steal } : { ifAvailable: true }, async (lock) => {
    if (!lock) { store.phase = "elsewhere"; store.bump(); return; }
    await store.start(); await new Promise(() => {});
  }).catch(() => { store.link?.dispose(); store.phase = "elsewhere"; store.bump(); }); // another tab took over
}
claim();
createRoot(document.getElementById("root")!).render(<App />);
