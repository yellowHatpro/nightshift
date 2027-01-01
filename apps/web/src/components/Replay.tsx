import { Pause, Play, X } from "lucide-react";
import { useEffect, useState, type CSSProperties } from "react";
import { api, type NightReport } from "../api";
import { clock } from "../ui";

const LENGTH_MS = 15_000;

/** Plays the night again in 15 seconds. `at` is the time that the timeline shows, and undefined means now. */
export function Replay({ begin, end, at, onSeek }: { begin: number; end: number; at?: number; onSeek: (at?: number) => void }) {
  const [playing, setPlaying] = useState(false);
  const [moments, setMoments] = useState<NightReport["moments"]>([]);
  const open = at !== undefined;
  const span = Math.max(1000, end - begin);

  useEffect(() => {
    if (open) api.report().then((r) => setMoments(r.moments), () => undefined);
  }, [open]);

  // One loop runs from Play to Pause. A move of the slider ends it.
  useEffect(() => {
    if (!playing || at === undefined) return;
    const startedAt = performance.now();
    let id = requestAnimationFrame(function step(time) {
      const next = at + (Math.max(0, time - startedAt) / LENGTH_MS) * span;
      onSeek(Math.min(end, next));
      if (next >= end) setPlaying(false);
      else id = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(id);
  }, [playing]);

  if (!open) {
    return (
      <button type="button" className="button replay-start" onClick={() => { onSeek(begin); setPlaying(true); }}>
        <Play size={12} /> Replay the night
      </button>
    );
  }
  const moment = moments.filter((m) => Date.parse(m.at) <= at).at(-1);
  const place = (at - begin) / span;
  return (
    <div className="replay">
      <button type="button" className="icon-button" aria-label={playing ? "Pause the replay" : "Play"}
        onClick={() => { if (!playing && at >= end) onSeek(begin); setPlaying(!playing); }}>
        {playing ? <Pause size={14} /> : <Play size={14} />}
      </button>
      <time>{clock(new Date(at).toISOString())}</time>
      <input type="range" min={0} max={1000} value={Math.round(place * 1000)} aria-label="Time of the night" aria-valuetext={clock(new Date(at).toISOString())}
        style={{ "--fill-to": place } as CSSProperties} onChange={(e) => { setPlaying(false); onSeek(begin + (Number(e.target.value) / 1000) * span); }} />
      <button type="button" className="icon-button" aria-label="Close the replay" onClick={() => { setPlaying(false); onSeek(undefined); }}><X size={14} /></button>
      <p>{moment ? <><b>{moment.title}</b> {moment.text}</> : "The night starts."}</p>
    </div>
  );
}
