import type { ReactNode } from "react";

const PATHS: Record<string, ReactNode> = {
  select: <path d="M5 3l12 7-5 1.5L9.5 17z" />,
  drop: <><path d="M10 17s5.5-5 5.5-9a5.5 5.5 0 0 0-11 0c0 4 5.5 9 5.5 9z" /><path d="M10 5.8v4.4M7.8 8h4.4" /></>,
  road: <><circle cx="10" cy="10" r="7" /><path d="M6 10h8" /></>,
  rain: <><path d="M6 11a3.2 3.2 0 0 1 .3-6.4A4.2 4.2 0 0 1 14.3 5.8 2.7 2.7 0 0 1 14 11z" /><path d="M7 14l-1 3M10.5 14l-1 3M14 14l-1 3" /></>,
  signal: <><path d="M3 8a10 10 0 0 1 14 0M6 11a6 6 0 0 1 8 0" /><circle cx="10" cy="14.5" r=".8" /><path d="M4 17L16 3" /></>,
  plus: <path d="M10 4v12M4 10h12" />, minus: <path d="M4 10h12" />, fit: <path d="M4 8V4h4M12 4h4v4M16 12v4h-4M8 16H4v-4" />,
  play: <path d="M6 4l10 6-10 6z" />, pause: <path d="M7 4v12M13 4v12" />, close: <path d="M5 5l10 10M15 5L5 15" />,
  sun: <><circle cx="10" cy="10" r="3.5" /><path d="M10 2v2M10 16v2M2 10h2M16 10h2M4.3 4.300l1.4 1.400M14.3 14.300l1.4 1.400M4.3 15.700l1.4-1.400M14.3 5.700l1.4-1.4" /></>,
  moon: <path d="M16 11.500A6.5 6.5 0 0 1 8.5 4 6.5 6.5 0 1 0 16 11.500z" />,
  search: <><circle cx="9" cy="9" r="5" /><path d="M13 13l4 4" /></>, help: <><path d="M7.5 7.500a2.5 2.5 0 1 1 3.5 2.300c-.7.3-1 .8-1 1.7" /><circle cx="10" cy="14.5" r=".6" /></>,
  out: <path d="M8 4H4v12h4M9 10h8M14 7l3 3-3 3" />, back: <path d="M12 4l-6 6 6 6" />, grip: <path d="M7.5 5v.01M7.5 10v.01M7.5 15v.01M12.5 5v.01M12.5 10v.01M12.5 15v.01" />,
};
export const Icon = ({ n, size = 18 }: { n: string; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{PATHS[n]}</svg>
);

/** Same shapes as on the map: ring = on time, triangle = tight, diamond = late. */
export const Risk = ({ k }: { k: number }) => (
  <svg className={`risk r${k}`} width="12" height="12" viewBox="0 0 12 12" role="img" aria-label={["On time", "Tight", "Late"][k]}>
    {k === 0 ? <circle cx="6" cy="6" r="3.6" fill="none" stroke="currentColor" strokeWidth="1.8" /> : k === 1 ? <path d="M6 1l5 9.500H1z" fill="currentColor" /> : <path d="M6 0l6 6-6 6-6-6z" fill="currentColor" />}
  </svg>
);
export const Credits = ({ how }: { how?: () => void }) => (
  <p className="credits">{how && <button className="how-link" onClick={how}>How it works</button>}<a href="https://bhaveet007.github.io">Built by Bhaveet Kumar</a><a href="mailto:bhaveetkumar0@gmail.com">Work with me</a></p>
);

export function setTheme(t: "day" | "night") {
  document.documentElement.dataset["theme"] = t; try { localStorage.setItem("fleetline.theme", t); } catch { /* not saved */ }
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t === "day" ? "#fbfaf6" : "#151b1e"); window.dispatchEvent(new Event("fleetline-theme"));
}
export const themeNow = () => (document.documentElement.dataset["theme"] === "day" ? "day" : "night");
export const ThemeButton = () => (
  <button className="icon" onClick={() => setTheme(themeNow() === "day" ? "night" : "day")} aria-label="Switch between day and night" title="Day or night (T)"><span className="when-night"><Icon n="sun" /></span><span className="when-day"><Icon n="moon" /></span></button>
);
