import {
  useCallback, useEffect, useRef, useState, useSyncExternalStore,
} from "react";
import { Icon } from "../components/Icon";
import { toast } from "../components/Toast";
import { openContextMenu, type CtxItem } from "../components/ContextMenu";
import { customMedia, loadProgress, loadSettings, saveProgress, pushHistory, type Settings } from "../lib/store";
import { noteProgress as libNote, notePlay as libNotePlay } from "../lib/library";
import { fmtTime, pct } from "../lib/format";
import { invoke, isTauri, openMediaFile, openSubtitleFile, APP_VERSION } from "../lib/tauri";
import { videoQueue, type RepeatMode } from "../lib/videoQueue";
import { robustSeek } from "../lib/media";
// v0.18.0 — ULTRA SMOOTH: engine ticks feed this clock, not React state
import { clock } from "../lib/clock";
import { engineStore, onMpvEvent, attachEngine, detachEngine, parseTracks } from "../lib/engine";
import { audioStore, stopSession, type AudioState } from "../lib/audio";
import { sleepTimer } from "../lib/sleep";
// v0.17.0 — ULTRA: save-this-spot bookmarks
import { listBookmarks, addBookmark, removeBookmark, clearBookmarks, type BM } from "../lib/bookmarks";
import { addWatch } from "../lib/watchtime";
import type { VideoItem } from "../lib/data";

type MenuKind = "speed" | "subs" | "audio" | "sleep" | "chapters" | "bm" | null;
type Aspect = "fit" | "fill" | "stretch" | "16:9" | "4:3";

const ASPECTS: { id: Aspect; label: string }[] = [
  { id: "fit", label: "Fit (letterbox)" },
  { id: "fill", label: "Fill (crop)" },
  { id: "stretch", label: "Stretch" },
  { id: "16:9", label: "Force 16:9" },
  { id: "4:3", label: "Force 4:3" },
];

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

// ---- v0.18.0 — ULTRA SMOOTH leaves ----------------------------------------
// These two subscribe to the playback clock and repaint their few DOM nodes
// directly (textContent / value / --fill). The Player tree itself never
// re-renders on engine ticks anymore — the fill bar moves at rAF rate while
// 1700 lines of JSX sit perfectly still. While the user scrubs, `scrubVal`
// (React state, passed down) stays the source of truth and the clock
// subscription stands aside.
function ClockTimeLabel({ dur, scrubVal }: { dur: number; scrubVal: number | null }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const paint = () => {
      if (ref.current && scrubVal === null) ref.current.textContent = fmtTime(clock.now());
    };
    paint();
    return clock.sub(paint);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrubVal]);
  const shown = scrubVal !== null && dur > 0 ? (scrubVal / 1000) * dur : clock.now();
  return <span className="seek-time" ref={ref}>{fmtTime(shown)}</span>;
}

function ClockSeekSlider({
  dur, scrubVal, bufferedPct, chapters, bookmarks, onInput, onCommit,
}: {
  dur: number;
  scrubVal: number | null;
  bufferedPct: number;
  chapters: { title: string; time: number }[];
  bookmarks: BM[];
  onInput: (raw: number) => void;
  onCommit: () => void;
}) {
  const inRef = useRef<HTMLInputElement>(null);
  const scrubRef = useRef(scrubVal);
  scrubRef.current = scrubVal;
  // hover lives INSIDE the leaf: hovering the seek bar used to re-render the
  // whole Player at pointer-move rate — now it re-renders this 30-line leaf
  const [hoverPct, setHoverPct] = useState<number | null>(null);
  useEffect(() => {
    const paint = () => {
      const el = inRef.current;
      if (!el || scrubRef.current !== null) return; // dragging: React owns the value
      el.value = String(Math.round(pct(clock.now(), dur) * 10));
      el.style.setProperty("--fill", `${pct(clock.now(), dur)}%`);
    };
    paint();
    return clock.sub(paint);
  }, [dur]);
  const displayPct = scrubVal !== null ? scrubVal / 10 : pct(clock.now(), dur);
  return (
    <div
      style={{ position: "relative", flex: 1, minWidth: 0 }}
      onMouseMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        const p = clamp(((e.clientX - r.left) / r.width) * 100, 0, 100);
        setHoverPct(Number.isFinite(p) ? p : null);
      }}
      onMouseLeave={() => setHoverPct(null)}
    >
      <input
        type="range"
        className="slider thin"
        min={0}
        max={1000}
        step={1}
        value={Math.round(displayPct * 10)}
        style={{ ["--fill" as string]: `${displayPct}%`, ["--buffered" as string]: `${bufferedPct}%` }}
        onChange={(e) => onInput(Number(e.target.value))}
        onPointerUp={onCommit}
        onKeyUp={onCommit}
        onBlur={onCommit}
        aria-label="Seek"
      />
      {chapters.length > 0 && dur > 0 && chapters.map((c, i) => (
        <span
          key={`ch${i}`}
          className="seek-tick"
          style={{ left: `${pct(c.time, dur)}%` }}
          title={c.title || `Chapter ${i + 1}`}
        />
      ))}
      {bookmarks.length > 0 && dur > 0 && bookmarks.map((b) => (
        <span
          key={`bm${b.at}`}
          className="seek-bm"
          style={{ left: `${pct(b.t, dur)}%` }}
          title={`Bookmark ${fmtTime(b.t)}`}
        />
      ))}
      {hoverPct !== null && dur > 0 && (
        <div className="seek-preview" style={{ left: `${hoverPct}%` }}>
          {fmtTime((hoverPct / 100) * dur)}
        </div>
      )}
    </div>
  );
}

export function Player({ settings }: { settings: Settings }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const lastSave = useRef(0);
  const lastPreview = useRef(0);
  const boostWarned = useRef(false);
  const cueSnap = useRef<{ c: VTTCue; s: number; e: number }[] | null>(null);
  const webAudio = useRef<{
    ctx: AudioContext;
    src: MediaElementAudioSourceNode;
    gain: GainNode;
    delay: DelayNode;
    forSrc: string;
  } | null>(null);

  const custom = useSyncExternalStore(customMedia.sub, customMedia.get);
  const queue = useSyncExternalStore(videoQueue.sub, videoQueue.get);
  const eng = useSyncExternalStore(engineStore.sub, engineStore.get);
  const isMpv = eng.kind === "mpv";

  const [playing, setPlaying] = useState(false);
  // v0.18.0 — ULTRA SMOOTH: `time` left React state. Engine ticks feed the
  // module-level clock (src/lib/clock.ts) and the seek-bar leaves subscribe;
  // what stays here is the chapter index — it flips a few times per video,
  // not 4×/second.
  const [curChapter, setCurChapter] = useState(-1);
  const [dur, setDur] = useState(0);
  const [bufferedPct, setBufferedPct] = useState(0);
  const [vol, setVol] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(settings.defaultSpeed);
  const [subs, setSubs] = useState(false);
  const [menu, setMenu] = useState<MenuKind>(null);
  const [fs, setFs] = useState(false);
  const [fsIdle, setFsIdle] = useState(false);
  const [pip, setPip] = useState(false);

  // timeline scrubbing — null = idle; 0..1000 while dragging
  const [scrubVal, setScrubVal] = useState<number | null>(null);

  // VLC-grade state
  const [loopA, setLoopA] = useState<number | null>(null);
  const [loopB, setLoopB] = useState<number | null>(null);
  const [aspect, setAspect] = useState<Aspect>("fit");
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [adjust, setAdjust] = useState({ brightness: 100, contrast: 100, saturate: 100, hue: 0 });
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [subDelay, setSubDelay] = useState(0);
  const [audioDelay, setAudioDelay] = useState(0);
  const [showStats, setShowStats] = useState(false);
  const [engStats, setEngStats] = useState<{
    hwdec: string; vo: string; vf_fps: number; fps: number; dropped: number; avsync: number; bitrate: number;
  } | null>(null);
  const [jumpOpen, setJumpOpen] = useState(false);
  const [takeover, setTakeover] = useState(0);
  // v0.19.0 — ULTRA EASY: keep the player floating above every other window
  const [onTop, setOnTop] = useState(false);
  const [queueOpen, setQueueOpen] = useState(true);
  // v0.15.0 — the WebView <video> can silently fail (HEVC/AC-3 on machines
  // where the native engine is down): black stage, zero feedback. This state
  // powers the honest "can't decode here" rescue card instead.
  const [vidErr, setVidErr] = useState(false);
  const [vidRetry, setVidRetry] = useState(0);
  const sleep = useSyncExternalStore(sleepTimer.sub, sleepTimer.get);
  const [osd, setOsd] = useState<{ id: number; msg: string } | null>(null);
  const [tracks, setTracks] = useState<{ id: number; type: string; title?: string; lang?: string; codec?: string; default?: boolean }[]>([]);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  // v0.17.0 — ULTRA: embedded chapters (mpv) + per-video bookmarks (all engines)
  const [chapters, setChapters] = useState<{ title: string; time: number }[]>([]);
  const [bookmarks, setBookmarks] = useState<BM[]>([]);

  const vid = queue.items[queue.index] ?? queue.items[0];
  const src = custom.url || vid.src;
  const title = custom.url ? custom.name : vid.title;
  // LIVE stream (IPTV / open radio video): no duration, no seekbar scrubbing
  const isLive = !!custom.live && !!custom.url;
  // what the native engine opens: real file path for external files, else the
  // bundled sample (mpv resolves the basename against the app resources)
  const loadSrc = custom.path || custom.url || vid.src;
  // v0.17.0 — bookmark identity: stable across sessions. Path for external
  // files, library id for the built-in queue — never the blob/object URL.
  const bmKey = custom.url ? (custom.path || `custom:${custom.name}`) : vid.id;

  const osdTimer = useRef(0);
  const lastLibNote = useRef(0);
  const showOsd = useCallback((msg: string) => {
    setOsd({ id: Date.now(), msg });
    window.clearTimeout(osdTimer.current);
    osdTimer.current = window.setTimeout(() => setOsd(null), 1000);
  }, []);

  // ---- sidebar auto-hide signal -------------------------------------------
  useEffect(() => {
    window.dispatchEvent(new CustomEvent("omp:video-state", { detail: { playing } }));
  }, [playing]);
  useEffect(() => () => {
    window.dispatchEvent(new CustomEvent("omp:video-state", { detail: { playing: false } }));
  }, []);

  // ---- external navigation (Home "continue watching") ---------------------
  useEffect(() => {
    const on = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      customMedia.set({ name: "", url: "" });
      videoQueue.playId(id);
    };
    window.addEventListener("omp:play-video", on);
    return () => window.removeEventListener("omp:play-video", on);
  }, []);

  // reset per-file state when the source changes
  useEffect(() => {
    setLoopA(null);
    setLoopB(null);
    setSubDelay(0);
    setAudioDelay(0);
    setTracks([]);
    setDims(null);
    setChapters([]);
    setCurChapter(-1);
    setVidErr(false);
    cueSnap.current = null;
    // v0.15.0 — stall watchdog: if the WebView can't even read the header
    // (unsupported codec/container), loadedmetadata never fires and the user
    // would stare at a black stage forever. 12s and still no data → rescue card.
    const w = setTimeout(() => {
      const v = videoRef.current;
      if (v && !v.duration && v.readyState < 2) setVidErr(true);
    }, 12000);
    return () => clearTimeout(w);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, vidRetry]);

  // v0.17.0 — bookmarks follow the media identity
  useEffect(() => {
    setBookmarks(listBookmarks(bmKey));
  }, [bmKey]);

  /* ---------------- native mpv engine lifecycle ---------------- */

  // attach the video surface + detach on unmount / engine switch.
  // Phase 3: when an AUDIO session owns the engine, skip attaching — the
  // engine is already alive (hidden surface); Player becomes a view over it
  // and can take over by pressing play.
  useEffect(() => {
    if (!isTauri || !isMpv) return;
    if (audioStore.get().track) return;
    let dead = false;
    void (async () => {
      const ok = await attachEngine(settings.hwAccel);
      if (!ok && !dead) {
        toast("Native engine unavailable — using WebView playback", "info");
        return;
      }
      // v0.17.0 — the persisted audio EQ (incl. Night) survives engine
      // rebuilds: a fresh video attach resets `af` to flat, so re-stick it
      void invoke("mpv_set_af", { preset: loadSettings().audioEq || "off" }).catch(() => {});
    })();
    return () => {
      dead = true;
      detachEngine();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMpv]);

  // keep the native surface glued to the stage rect (resize / fullscreen / DPI)
  const lastRect = useRef("");
  useEffect(() => {
    if (!isMpv) return;
    const push = () => {
      const el = stageRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const key = [r.left, r.top, r.width, r.height].map((n) => Math.round(n)).join(",");
      if (key === lastRect.current || r.width < 2 || r.height < 2) return;
      lastRect.current = key;
      void invoke("mpv_set_rect", { x: r.left, y: r.top, w: r.width, h: r.height });
    };
    push();
    const ro = new ResizeObserver(push);
    if (stageRef.current) ro.observe(stageRef.current);
    window.addEventListener("resize", push);
    const iv = window.setInterval(push, 800); // covers monitor moves / DPI changes
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", push);
      window.clearInterval(iv);
    };
  }, [isMpv]);

  // mpv mode: load the file (with resume) whenever the source changes.
  // Gate: don't hijack a live audio session — the idle-stage notice offers
  // "Stop music" instead. External files (custom.url) are explicit intent.
  useEffect(() => {
    if (!isMpv || !loadSrc) return;
    if (!custom.url && audioStore.get().track) return;
    if (!custom.url) {
      const p = loadProgress()[vid.id];
      const start = p && p.t > 3 && pct(p.t, p.d) < 97 ? p.t : 0;
      if (start > 3) toast(`Resumed at ${fmtTime(start)}`, "info");
      pushHistory({ id: vid.id, kind: "video", name: vid.title, at: Date.now(), thumb: vid.poster });
      void invoke("mpv_load", { source: loadSrc, start });
    } else {
      const start = custom.startAt && custom.startAt > 3 ? custom.startAt : 0;
      if (start > 3) toast(`Resumed at ${fmtTime(start)}`, "info");
      if (custom.path) void libNotePlay(custom.path);
      void invoke("mpv_load", { source: loadSrc, start });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMpv, loadSrc, takeover]);

  // mpv mode: engine events → the same state the web controls bind to
  useEffect(() => {
    if (!isMpv) return;
    return onMpvEvent((e) => {
      switch (e.kind) {
        case "tick": {
          clock.set(e.t);
          syncChapter(e.t);
          addWatch("video", e.t);
          const now = Date.now();
          if (!custom.url && now - lastSave.current > 2000) {
            lastSave.current = now;
            saveProgress(vid.id, e.t, dur);
          }
          // Phase 2: real library progress (external/library files)
          if (custom.path && now - lastLibNote.current > 4000) {
            lastLibNote.current = now;
            void libNote(custom.path, e.t, dur);
          }
          break;
        }
        case "duration":
          setDur(e.d);
          break;
        case "loaded": {
          setDur(e.d ?? 0);
          setTracks(parseTracks(e.tracks ?? "").map((t) => ({
            id: t.id, type: t.type, title: t.title, lang: t.lang, codec: t.codec,
          })));
          setDims(e.vw ? { w: e.vw, h: e.vh } : null);
          // v0.17.0 — embedded chapters ride the same event: one IPC per load
          void invoke<{ chapters: { title: string; time: number }[] } | null>("mpv_chapters")
            .then((s) => {
              const chs = Array.isArray(s?.chapters) ? s.chapters : [];
              setChapters(chs);
              syncChapter(clock.now(), chs);
            })
            .catch(() => setChapters([]));
          break;
        }
        case "pause":
          setPlaying(!e.paused);
          break;
        case "ended": {
          if (custom.url) {
            if (custom.path) void libNote(custom.path, 0, dur || 0);
            break;
          }
          // sleep timer "stop after this video" — hold instead of advancing
          if (sleepTimer.consumeEndHold()) { setPlaying(false); break; }
          if (queue.repeat === "one") {
            void invoke("mpv_seek", { t: 0 });
            void invoke("mpv_set_paused", { v: false });
          } else {
            saveProgress(vid.id, 0, 0);
            const nxt = videoQueue.next(false);
            if (!nxt) setPlaying(false);
          }
          break;
        }
        case "file-error":
          if (e.msg && e.msg.includes("stopped")) break;
          toast(`Playback failed: ${e.msg ?? "unknown error"}`, "err");
          break;
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMpv, custom.url, dur, queue.repeat, vid.id]);

  // html.mpv-live: every layer over the stage turns transparent so the native
  // surface (rendering BELOW the webview) shows through. Phase 3: NOT while
  // an audio session owns the engine — there is no video to show through.
  const audioState = useSyncExternalStore(audioStore.sub, audioStore.get as () => AudioState);
  useEffect(() => {
    document.documentElement.classList.toggle("mpv-live", isMpv && !audioState.track);
    return () => document.documentElement.classList.remove("mpv-live");
  }, [isMpv, audioState.track]);

  // sleep timer fired — pause the WEB <video> (mpv is paused by the audio
  // service listener; on the web engine each element owns its own pause)
  useEffect(() => {
    const onSleepFire = () => {
      const v = videoRef.current;
      if (v && !v.paused) v.pause();
    };
    window.addEventListener("omp:sleep-fire", onSleepFire);
    return () => window.removeEventListener("omp:sleep-fire", onSleepFire);
  }, []);

  // Stats for nerds — demand-driven: the 1s engine probe runs ONLY while the
  // overlay is open (spec: "no unnecessary timers"); closed = zero cost.
  useEffect(() => {
    if (!showStats || !isMpv) { setEngStats(null); return; }
    let dead = false;
    const pull = () => {
      void invoke<{
        hwdec: string; vo: string; vf_fps: number; fps: number; dropped: number; avsync: number; bitrate: number;
      } | null>("mpv_stats").then((s) => { if (!dead) setEngStats(s ?? null); });
    };
    pull();
    const iv = window.setInterval(pull, 1000);
    return () => { dead = true; window.clearInterval(iv); };
  }, [showStats, isMpv]);

  // engine-scoped transforms + adjustments (GPU-side, ~zero CPU cost)
  useEffect(() => {
    if (!isMpv) return;
    void invoke("mpv_set_transform", { aspect, zoom, rotate: rotation });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMpv, aspect, zoom, rotation]);
  useEffect(() => {
    if (!isMpv) return;
    void invoke("mpv_set_eq", {
      b: adjust.brightness - 100,
      c: adjust.contrast - 100,
      s: adjust.saturate - 100,
      h: adjust.hue,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMpv, adjust]);
  useEffect(() => {
    if (!isMpv) return;
    void invoke("mpv_set_speed", { v: rate });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMpv, rate]);

  // apply rate
  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = rate;
  }, [rate, src]);

  // release WebAudio graph when source changes / unmount
  useEffect(() => {
    const g = webAudio.current;
    if (g && g.forSrc !== src) {
      try { g.src.disconnect(); } catch { /* noop */ }
      webAudio.current = null;
    }
  }, [src]);
  useEffect(() => () => {
    const g = webAudio.current;
    if (g) { try { g.ctx.close(); } catch { /* noop */ } }
  }, []);

  const canBoost = (s: string) => {
    try {
      return new URL(s, location.href).origin === location.origin || s.startsWith("blob:");
    } catch { return false; }
  };

  const ensureGraph = (v: HTMLVideoElement, s: string) => {
    const g = webAudio.current;
    if (g && g.forSrc === s) { void g.ctx.resume(); return g; }
    if (g) { try { g.src.disconnect(); } catch { /* noop */ } }
    try {
      const ctx = g?.ctx ?? new AudioContext();
      void ctx.resume();
      const srcNode = ctx.createMediaElementSource(v);
      const gain = ctx.createGain();
      const delay = ctx.createDelay(10);
      srcNode.connect(gain);
      gain.connect(delay);
      delay.connect(ctx.destination);
      const next = { ctx, src: srcNode, gain, delay, forSrc: s };
      webAudio.current = next;
      return next;
    } catch {
      return null;
    }
  };

  const setVolume = (val: number) => {
    const target = clamp(val, 0, 2);
    setVol(target);
    setMuted(target === 0);
    if (isMpv) {
      // native: volume 0..200 with no WebAudio graph needed
      void invoke("mpv_set_volume", { v: target * 100 });
      void invoke("mpv_set_muted", { v: target === 0 });
      showOsd(target === 0 ? "Muted" : `Volume ${Math.round(target * 100)}%`);
      return;
    }
    const v = videoRef.current;
    let t2 = target;
    if (t2 > 1) {
      if (!canBoost(src)) {
        t2 = 1;
        if (!boostWarned.current) {
          boostWarned.current = true;
          toast("Volume boost needs a same-origin file — capped at 100%", "info");
        }
      } else if (v) {
        const g = ensureGraph(v, src);
        if (!g) t2 = 1;
      }
    }
    setVol(t2);
    setMuted(t2 === 0);
    if (v) {
      const g = webAudio.current;
      if (t2 > 1 && g) {
        v.volume = 1;
        v.muted = false;
        g.gain.gain.value = t2;
      } else {
        if (g) g.gain.gain.value = 1;
        v.volume = t2;
        v.muted = t2 === 0;
      }
    }
    showOsd(t2 === 0 ? "Muted" : `Volume ${Math.round(t2 * 100)}%`);
  };

  const toggleMute = () => {
    const next = !muted;
    if (isMpv) {
      void invoke("mpv_set_muted", { v: next });
      setMuted(next);
      showOsd(next ? "Muted" : `Volume ${Math.round(vol * 100)}%`);
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    v.muted = next;
    setMuted(next);
    showOsd(next ? "Muted" : `Volume ${Math.round(vol * 100)}%`);
  };

  const togglePlay = useCallback(() => {
    if (isMpv) {
      // an audio session owns the engine and no video is loaded → take over
      if (audioStore.get().track) {
        stopSession();
        setTakeover((t) => t + 1);
        return;
      }
      void invoke("mpv_toggle_pause");
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) v.play().catch(() => {});
    else v.pause();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMpv]);

  /** absolute seek through whichever engine is live (no-op on LIVE streams) */
  const doSeek = (target: number) => {
    if (isLive) return;
    if (isMpv) {
      void invoke("mpv_seek", { t: Math.max(0, target) });
      clock.set(Math.max(0, target));
      syncChapter(target);
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    void robustSeek(v, target, src);
    clock.set(v.currentTime);
    syncChapter(v.currentTime);
  };

  const stopPlayback = () => {
    if (isMpv) {
      void invoke("mpv_stop");
      clock.set(0);
      syncChapter(0);
      showOsd("Stopped");
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    v.pause();
    void robustSeek(v, 0, src);
    clock.set(0);
    syncChapter(0);
    showOsd("Stopped");
  };

  const seekBy = useCallback((delta: number, msg?: string) => {
    if (isLive) return;
    if (isMpv) {
      void invoke("mpv_seek", { t: delta, rel: true });
      const nt = Math.max(0, clock.now() + delta);
      clock.set(nt);
      syncChapter(nt);
      if (msg) showOsd(msg);
      return;
    }
    const v = videoRef.current;
    if (!v || !Number.isFinite(v.duration)) return;
    void robustSeek(v, v.currentTime + delta, src);
    clock.set(v.currentTime);
    syncChapter(v.currentTime);
    if (msg) showOsd(msg);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showOsd, src, isMpv, isLive]);

  // ---- A-B loop (native ab-loop on the mpv engine) -------------------------
  const abLoop = () => {
    if (isLive) { showOsd("A-B loop off on live streams"); return; }
    if (isMpv) {
      if (loopA === null) {
        setLoopA(clock.now());
        showOsd(`A-B loop: start ${fmtTime(clock.now())}`);
      } else if (loopB === null) {
        if (clock.now() <= loopA) { setLoopA(null); void invoke("mpv_set_ab", { a: null, b: null }); showOsd("A-B loop cleared"); return; }
        setLoopB(clock.now());
        void invoke("mpv_set_ab", { a: loopA, b: clock.now() });
        showOsd(`A-B loop on (${fmtTime(loopA)} → ${fmtTime(clock.now())})`);
      } else {
        setLoopA(null);
        setLoopB(null);
        void invoke("mpv_set_ab", { a: null, b: null });
        showOsd("A-B loop off");
      }
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    if (loopA === null) {
      setLoopA(v.currentTime);
      showOsd(`A-B loop: start ${fmtTime(v.currentTime)}`);
    } else if (loopB === null) {
      if (v.currentTime <= loopA) { setLoopA(null); showOsd("A-B loop cleared"); return; }
      setLoopB(v.currentTime);
      showOsd(`A-B loop on (${fmtTime(loopA)} → ${fmtTime(v.currentTime)})`);
    } else {
      setLoopA(null);
      setLoopB(null);
      showOsd("A-B loop off");
    }
  };

  // ---- snapshot (native screenshot on mpv, canvas on the web engine) --------
  const snapshot = () => {
    if (isMpv) {
      void invoke<string>("mpv_snapshot").then((p) => {
        if (p) toast(`Snapshot saved — ${p}`, "ok");
        else toast("Snapshot failed", "err");
      });
      return;
    }
    const v = videoRef.current;
    if (!v || !v.videoWidth) { toast("Nothing to capture yet", "err"); return; }
    try {
      const c = document.createElement("canvas");
      c.width = v.videoWidth;
      c.height = v.videoHeight;
      const cx = c.getContext("2d");
      if (!cx) throw new Error("no 2d");
      cx.drawImage(v, 0, 0);
      c.toBlob((b) => {
        if (!b) { toast("Snapshot failed", "err"); return; }
        const a = document.createElement("a");
        a.href = URL.createObjectURL(b);
        const d = new Date();
        const p = (n: number) => String(n).padStart(2, "0");
        a.download = `OMP-snapshot-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.png`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        toast("Snapshot saved", "ok");
      }, "image/png");
    } catch {
      toast("Snapshot blocked for this file's source", "err");
    }
  };

  // ---- chapters (v0.17.0 — embedded MKV/MP4 chapters, mpv engine) ----------
  // current chapter index, recomputed on the ticks we already touch —
  // setState with the same value bails out, so this costs nothing until the
  // playhead actually crosses a chapter boundary
  const chaptersRef = useRef(chapters);
  chaptersRef.current = chapters;
  const syncChapter = (t: number, list?: { title: string; time: number }[]) => {
    const chs = list ?? chaptersRef.current;
    let idx = -1;
    for (let i = 0; i < chs.length; i++) {
      if (chs[i].time <= t + 0.05) idx = i;
      else break;
    }
    setCurChapter(idx);
  };

  const chapterTo = (idx: number) => {
    const c = chapters[idx];
    if (!c || isLive) return;
    doSeek(c.time);
    showOsd(`Chapter ${idx + 1}${c.title ? ` · ${c.title}` : ""}`);
  };

  const nextChapter = () => {
    if (!chapters.length || isLive) return;
    const idx = chapters.findIndex((c) => c.time > clock.now() + 0.5);
    if (idx >= 0) chapterTo(idx);
    else showOsd("No more chapters");
  };

  const prevChapter = () => {
    if (!chapters.length || isLive) return;
    // VLC rule: a few seconds in → back to the chapter's own start; deeper
    // than that → to the previous chapter
    if (curChapter >= 0 && clock.now() - chapters[curChapter].time > 3) chapterTo(curChapter);
    else if (curChapter > 0) chapterTo(curChapter - 1);
    else { doSeek(0); showOsd("Chapter 1"); }
  };

  // ---- bookmarks (v0.17.0 — save-this-spot pins, all engines) --------------
  const addBm = () => {
    if (isLive) { showOsd("Bookmarks off on live streams"); return; }
    const b = addBookmark(bmKey, clock.now());
    setBookmarks((bs) => [...bs.filter((x) => x.at !== b.at), b].sort((x, y) => x.t - y.t));
    showOsd(`Bookmark ${fmtTime(clock.now())}`);
    toast(`Bookmark added at ${fmtTime(clock.now())}`, "ok");
  };
  const delBm = (at: number) => {
    removeBookmark(bmKey, at);
    setBookmarks((bs) => bs.filter((b) => b.at !== at));
  };
  const clearBms = () => {
    clearBookmarks(bmKey);
    setBookmarks([]);
    showOsd("Bookmarks cleared");
  };

  // ---- subtitle delay (cue shifting on web, native sub-delay on mpv) --------
  const bumpSubDelay = (d: number) => {
    if (isMpv) {
      const next = clamp(+(subDelay + d).toFixed(1), -30, 30);
      setSubDelay(next);
      void invoke("mpv_set_delays", { sub: next, audio: audioDelay });
      showOsd(`Subtitle delay ${next > 0 ? "+" : ""}${next}s`);
      return;
    }
    const v = videoRef.current;
    if (!subs) { toast("Turn subtitles on first (C)", "info"); return; }
    const tt = v?.textTracks?.[0];
    if (!tt || !tt.cues || tt.cues.length === 0) { toast("No subtitle cues loaded", "err"); return; }
    if (!cueSnap.current) {
      cueSnap.current = Array.from(tt.cues).map((c) => {
        const cue = c as VTTCue;
        return { c: cue, s: cue.startTime, e: cue.endTime };
      });
    }
    const next = clamp(+(subDelay + d).toFixed(1), -30, 30);
    for (const { c, s, e } of cueSnap.current) {
      c.startTime = Math.max(0, s + next);
      c.endTime = Math.max(0.1, e + next);
    }
    const mode = tt.mode;
    tt.mode = "hidden";
    tt.mode = mode;
    setSubDelay(next);
    showOsd(`Subtitle delay ${next > 0 ? "+" : ""}${next}s`);
  };

  // ---- audio delay (native audio-delay on mpv, WebAudio on web) -------------
  const bumpAudioDelay = (d: number) => {
    const next = clamp(+(audioDelay + d).toFixed(1), 0, 10);
    if (isMpv) {
      setAudioDelay(next);
      void invoke("mpv_set_delays", { sub: subDelay, audio: next });
      showOsd(next === 0 ? "Audio delay reset" : `Audio delay +${next}s`);
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    if (!canBoost(src)) { toast("Audio delay needs a same-origin file", "info"); return; }
    const g = ensureGraph(v, src);
    if (!g) { toast("Audio engine unavailable", "err"); return; }
    g.delay.delayTime.value = next;
    setAudioDelay(next);
    showOsd(next === 0 ? "Audio delay reset" : `Audio delay +${next}s`);
  };

  // ---- fullscreen + always-on-top -------------------------------------------
  const toggleFullscreen = () => {
    const el = stageRef.current?.closest(".player-wrap") as HTMLElement | null;
    if (!el) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else el.requestFullscreen().catch(() => toast("Fullscreen blocked", "err"));
  };

  // v0.19.0 — ULTRA EASY: pin the player above every other window (music
  // videos, tutorials, notes on the side). JS API, no native code; the
  // capability rides in capabilities/default.json.
  const toggleOnTop = async () => {
    if (!isTauri) { toast("Always-on-top runs in the desktop app", "info"); return; }
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const next = !onTop;
      await getCurrentWindow().setAlwaysOnTop(next);
      setOnTop(next);
      showOsd(next ? "Always on top: on" : "Always on top: off");
    } catch {
      toast("Could not change always-on-top", "err");
    }
  };

  useEffect(() => {
    const on = () => setFs(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", on);
    return () => document.removeEventListener("fullscreenchange", on);
  }, []);

  // auto-hide chrome while playing + mouse idle (fullscreen AND windowed)
  const idleTimer = useRef(0);
  useEffect(() => {
    const bump = () => {
      setFsIdle(false);
      window.clearTimeout(idleTimer.current);
      idleTimer.current = window.setTimeout(() => setFsIdle(true), 2600);
    };
    bump();
    window.addEventListener("pointermove", bump);
    window.addEventListener("pointerdown", bump);
    return () => {
      window.removeEventListener("pointermove", bump);
      window.removeEventListener("pointerdown", bump);
      window.clearTimeout(idleTimer.current);
    };
  }, []);

  const togglePip = async () => {
    if (isMpv) { toast("Picture-in-picture runs on the WebView engine (Settings → Playback engine)", "info"); return; }
    const v = videoRef.current;
    if (!v) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        setPip(false);
      } else {
        await v.requestPictureInPicture();
        setPip(true);
      }
    } catch {
      toast("Picture-in-picture unavailable here", "err");
    }
  };

  const openExternal = async () => {
    const f = await openMediaFile();
    if (!f) return;
    customMedia.set({ name: f.name, url: f.url, path: f.path });
    pushHistory({ id: `custom:${f.name}`, kind: "video", name: f.name, at: Date.now() });
    toast(isMpv ? `Opened ${f.name} on the native engine` : `Opened ${f.name}`, "ok");
  };

  const loadSubFile = async () => {
    const f = await openSubtitleFile();
    if (!f) return;
    if (isMpv && f.path) {
      void invoke("mpv_sub_add", { path: f.path }).then((ok) => {
        if (ok) {
          setSubs(true);
          void invoke("mpv_sub_visibility", { v: true });
          toast(`Subtitles: ${f.name}`, "ok");
        } else {
          toast("Could not load that subtitle file", "err");
        }
      });
      return;
    }
    toast("External subtitle files need the desktop app (mpv engine)", "info");
  };

  const toggleSubs = () => {
    if (isMpv) {
      const next = !subs;
      setSubs(next);
      void invoke("mpv_sub_visibility", { v: next });
      showOsd(next ? "Subtitles on" : "Subtitles off");
      return;
    }
    if (custom.url) { toast("Subtitles for external files arrive with the mpv engine (Phase 1.1)", "info"); return; }
    setSubs((s) => !s);
    showOsd(subs ? "Subtitles off" : "Subtitles on");
  };

  const nextVideo = (manual = true) => {
    if (custom.url) return;
    videoQueue.next(manual);
  };
  const prevVideo = () => {
    if (custom.url) return;
    videoQueue.prev();
  };

  // ---- timeline scrubbing (moved into the ClockSeekSlider leaf, v0.18.0) ----

  const onSeekInput = (raw: number) => {
    setScrubVal(raw);
    if (isMpv) {
      if (dur <= 0) return;
      const now = performance.now();
      if (now - lastPreview.current > 130) {
        lastPreview.current = now;
        void invoke("mpv_seek", { t: (raw / 1000) * dur });
      }
      return;
    }
    const v = videoRef.current;
    if (!v || !Number.isFinite(v.duration) || dur <= 0) return;
    const now = performance.now();
    if (now - lastPreview.current > 130) {
      lastPreview.current = now;
      void robustSeek(v, (raw / 1000) * v.duration, src);
    }
  };

  const commitSeek = useCallback(() => {
    setScrubVal((cur) => {
      if (cur === null) return null;
      if (isMpv) {
        if (dur > 0) void invoke("mpv_seek", { t: (cur / 1000) * dur });
        return null;
      }
      const v = videoRef.current;
      if (v && Number.isFinite(v.duration) && dur > 0) {
        void robustSeek(v, (cur / 1000) * v.duration, src);
      }
      return null;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dur, src, isMpv]);

  useEffect(() => {
    if (scrubVal === null) return;
    const up = () => commitSeek();
    window.addEventListener("pointerup", up);
    return () => window.removeEventListener("pointerup", up);
  }, [scrubVal, commitSeek]);

  // ---- stable hotkeys (VLC-grade set) -----------------------------------------
  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandler.current = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    if (document.querySelector(".modal, .overlay, .ctx-menu")) return;

    const k = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    const eat = () => { e.preventDefault(); e.stopPropagation(); };

    if (ctrl && (k === "g" || k === "G")) { eat(); setJumpOpen(true); return; }
    if (ctrl && (k === "o" || k === "O")) { eat(); void openExternal(); return; }
    if (ctrl && k === "ArrowRight") { eat(); seekBy(60, "+60s"); return; }
    if (ctrl && k === "ArrowLeft") { eat(); seekBy(-60, "−60s"); return; }
    if (e.altKey && (k === "j" || k === "J")) { eat(); bumpAudioDelay(-0.5); return; }
    if (e.altKey && (k === "k" || k === "K")) { eat(); bumpAudioDelay(0.5); return; }
    if (ctrl && (k === "b" || k === "B")) { eat(); addBm(); return; }
    if (ctrl || e.altKey) return; // never hijack browser combos
    if (k === "?") return; // App-level overlay

    switch (k) {
      case " ": case "k": case "K": eat(); togglePlay(); break;
      case "s": case "S": eat(); stopPlayback(); break;
      case "ArrowRight": eat(); if (e.shiftKey) seekBy(3, "+3s"); else seekBy(settings.seekStep, `+${settings.seekStep}s`); break;
      case "ArrowLeft": eat(); if (e.shiftKey) seekBy(-3, "−3s"); else seekBy(-settings.seekStep, `−${settings.seekStep}s`); break;
      case "ArrowUp": eat(); setVolume(vol + 0.05); break;
      case "ArrowDown": eat(); setVolume(vol - 0.05); break;
      case "j": case "J": eat(); seekBy(-10, "−10s"); break;
      case "l": case "L":
        if (e.shiftKey) { eat(); const m: RepeatMode = videoQueue.cycleRepeat(); showOsd(m === "off" ? "Loop off" : m === "all" ? "Loop all" : "Loop one"); }
        else { eat(); seekBy(10, "+10s"); }
        break;
      case "n": case "N": eat(); nextVideo(true); break;
      case "p": case "P": eat(); prevVideo(); break;
      case "f": case "F": eat(); toggleFullscreen(); break;
      case "m": case "M": eat(); toggleMute(); break;
      case "t": case "T": eat(); snapshot(); break;
      case "b": case "B": eat(); abLoop(); break;
      case "r": case "R": eat(); { const on = videoQueue.toggleShuffle(); showOsd(on ? "Shuffle on" : "Shuffle off"); } break;
      case "c": case "C": eat(); toggleSubs(); break;
      case "g": eat(); bumpSubDelay(-0.5); break;
      case "h": eat(); bumpSubDelay(0.5); break;
      case "a": case "A": eat(); {
        const i = ASPECTS.findIndex((a) => a.id === aspect);
        const nextA = ASPECTS[(i + 1) % ASPECTS.length];
        setAspect(nextA.id);
        showOsd(`Aspect: ${nextA.label}`);
      } break;
      case "z": case "Z":
        if (e.shiftKey) { eat(); setZoom(1); setRotation(0); showOsd("Transforms reset"); }
        else { eat(); const r = (rotation + 90) % 360; setRotation(r as 0 | 90 | 180 | 270); showOsd(`Rotate ${r}°`); }
        break;
      case "i": case "I": eat(); setShowStats((s) => !s); break;
      case "q": case "Q": eat(); setQueueOpen((o) => !o); break;
      case "[": eat(); setRate((r) => clamp(+(r - 0.25).toFixed(2), 0.25, 2.5)); showOsd(`Speed ${clamp(+(rate - 0.25).toFixed(2), 0.25, 2.5)}×`); break;
      case "]": eat(); setRate((r) => clamp(+(r + 0.25).toFixed(2), 0.25, 2.5)); showOsd(`Speed ${clamp(+(rate + 0.25).toFixed(2), 0.25, 2.5)}×`); break;
      case "Backspace": eat(); setRate(1); showOsd("Speed 1×"); break;
      case "+": case "=": eat(); setZoom((z) => clamp(+(z + 0.25).toFixed(2), 1, 2.5)); showOsd(`Zoom ${clamp(+(zoom + 0.25).toFixed(2), 1, 2.5)}×`); break;
      case "-": case "_": eat(); setZoom((z) => clamp(+(z - 0.25).toFixed(2), 1, 2.5)); showOsd(`Zoom ${clamp(+(zoom - 0.25).toFixed(2), 1, 2.5)}×`); break;
      case "*": eat(); setZoom(1); showOsd("Zoom reset"); break;
      case ",": eat(); seekBy(-1 / 30); break;
      case ".": eat(); seekBy(1 / 30); break;
      case "Home": eat(); doSeek(0); break;
      case "End": eat(); doSeek(Math.max(0, (dur || 0) - 0.1)); break;
      case "PageUp": eat(); prevChapter(); break;
      case "PageDown": eat(); nextChapter(); break;
      case "Escape": setAdjustOpen(false); break;
      default:
        if (/^[0-9]$/.test(k)) {
          eat();
          if (dur > 0) {
            doSeek((Number(k) / 10) * dur);
            showOsd(`${Number(k) * 10}%`);
          }
        }
    }
  };

  useEffect(() => {
    const on = (e: KeyboardEvent) => keyHandler.current(e);
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);

  // v0.18.0 — ULTRA EASY: the mouse wheel over the video changes the volume;
  // Shift+wheel seeks ±5s — VLC muscle memory, zero button hunting. A native
  // non-passive listener (React attaches wheel as passive on the root, so
  // preventDefault would be ignored there).
  const wheelHandler = useRef<(e: WheelEvent) => void>(() => {});
  wheelHandler.current = (e: WheelEvent) => {
    e.preventDefault();
    if (e.shiftKey) {
      const d = e.deltaY > 0 ? -5 : 5;
      seekBy(d, d > 0 ? "+5s" : "−5s");
    } else {
      setVolume(vol + (e.deltaY > 0 ? -0.05 : 0.05));
    }
  };
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const on = (e: WheelEvent) => wheelHandler.current(e);
    el.addEventListener("wheel", on, { passive: false });
    return () => el.removeEventListener("wheel", on);
  }, []);

  // jump-to-time modal: Esc closes (Player's own hotkeys are paused while an
  // overlay is up, so it needs its own listener)
  const jumpEsc = useRef<(e: KeyboardEvent) => void>(() => {});
  jumpEsc.current = (e: KeyboardEvent) => {
    if (e.key === "Escape") { e.stopPropagation(); setJumpOpen(false); }
  };
  useEffect(() => {
    if (!jumpOpen) return;
    const on = (e: KeyboardEvent) => jumpEsc.current(e);
    window.addEventListener("keydown", on, true);
    return () => window.removeEventListener("keydown", on, true);
  }, [jumpOpen]);

  // ---- context menus ------------------------------------------------------------
  const stageMenu = (x: number, y: number) => {
    const abLabel = loopA === null ? "Set loop start" : loopB === null ? "Set loop end" : "Clear A-B loop";
    openContextMenu(x, y, [
      { label: playing ? "Pause" : "Play", icon: playing ? "pause" : "play", hint: "Space", onClick: togglePlay },
      { label: "Stop", icon: "close", hint: "S", onClick: stopPlayback },
      { sep: true },
      {
        label: "Playback speed", icon: "gauge",
        sub: [
          ...[0.25, 0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => ({
            label: r === 1 ? "Normal" : `${r}×`, checked: r === rate,
            onClick: () => { setRate(r); showOsd(`Speed ${r}×`); },
          })),
          { sep: true },
          { label: "Slower", hint: "[", onClick: () => { const r = clamp(+(rate - 0.25).toFixed(2), 0.25, 2.5); setRate(r); showOsd(`Speed ${r}×`); } },
          { label: "Faster", hint: "]", onClick: () => { const r = clamp(+(rate + 0.25).toFixed(2), 0.25, 2.5); setRate(r); showOsd(`Speed ${r}×`); } },
        ],
      },
      {
        label: "Jump", icon: "clock",
        sub: [
          { label: "Forward 10s", hint: "L", onClick: () => seekBy(10, "+10s") },
          { label: "Back 10s", hint: "J", onClick: () => seekBy(-10, "−10s") },
          { label: "Forward 60s", hint: "Ctrl →", onClick: () => seekBy(60, "+60s") },
          { label: "Back 60s", hint: "Ctrl ←", onClick: () => seekBy(-60, "−60s") },
          { sep: true },
          { label: "Jump to time…", hint: "Ctrl+G", onClick: () => setJumpOpen(true) },
        ],
      },
      ...(chapters.length > 0 ? [{
        label: "Chapters", icon: "book",
        sub: chapters.map((c, i) => ({
          label: `${i + 1}. ${c.title || `Chapter ${i + 1}`} · ${fmtTime(c.time)}`,
          checked: i === curChapter,
          onClick: () => chapterTo(i),
        })),
      }] : []),
      {
        label: "Bookmarks", icon: "bookmark",
        sub: [
          { label: `Add bookmark at ${fmtTime(clock.now())}`, hint: "Ctrl+B", onClick: addBm, disabled: isLive },
          ...(bookmarks.length > 0
            ? bookmarks.map((b) => ({
                label: `Jump to ${fmtTime(b.t)}`, icon: "clock",
                onClick: () => doSeek(b.t),
              }))
            : []),
          ...(bookmarks.length > 0 ? [{ label: "Clear bookmarks", icon: "trash", danger: true, onClick: clearBms }] : []),
        ],
      },
      { sep: true },
      {
        label: "Aspect ratio", icon: "crop",
        sub: ASPECTS.map((a) => ({
          label: a.label, checked: aspect === a.id,
          onClick: () => { setAspect(a.id); showOsd(`Aspect: ${a.label}`); },
        })),
      },
      {
        label: "Zoom", icon: "zoomIn",
        sub: [
          { label: "Zoom in", hint: "+", onClick: () => setZoom((z) => clamp(+(z + 0.25).toFixed(2), 1, 2.5)) },
          { label: "Zoom out", hint: "−", onClick: () => setZoom((z) => clamp(+(z - 0.25).toFixed(2), 1, 2.5)) },
          { label: "Reset", hint: "*", onClick: () => { setZoom(1); showOsd("Zoom reset"); } },
        ],
      },
      {
        label: "Rotate", icon: "rotate",
        sub: [
          { label: "Rotate 90°", hint: "Z", onClick: () => setRotation(((rotation + 90) % 360) as 0 | 90 | 180 | 270) },
          { label: "Reset transforms", hint: "Shift+Z", onClick: () => { setZoom(1); setRotation(0); showOsd("Transforms reset"); } },
        ],
      },
      { label: "Video adjustments…", icon: "sun", onClick: () => setAdjustOpen((o) => !o) },
      { sep: true },
      { label: subs ? "Subtitles: On" : "Subtitles: Off", icon: "cc", hint: "C", onClick: toggleSubs, disabled: !isMpv && !!custom.url },
      {
        label: "Subtitle delay", icon: "type", disabled: !subs,
        sub: [
          { label: "−0.5s", hint: "G", onClick: () => bumpSubDelay(-0.5) },
          { label: "+0.5s", hint: "H", onClick: () => bumpSubDelay(0.5) },
          { label: `Current: ${subDelay > 0 ? "+" : ""}${subDelay}s`, disabled: true },
        ],
      },
      {
        label: "Audio delay", icon: "volume",
        sub: [
          { label: "+0.5s", hint: "Alt+J", onClick: () => bumpAudioDelay(-0.5) },
          { label: "+1s", hint: "Alt+K ×2", onClick: () => bumpAudioDelay(0.5) },
          { label: "Reset", onClick: () => bumpAudioDelay(-audioDelay) },
        ],
      },
      { sep: true },
      { label: abLabel, icon: "repeat", hint: "B", onClick: abLoop },
      { label: `Loop: ${queue.repeat === "off" ? "Off" : queue.repeat === "all" ? "All" : "One"}`, icon: "repeat", hint: "Shift+L", onClick: () => { const m = videoQueue.cycleRepeat(); showOsd(m === "off" ? "Loop off" : m === "all" ? "Loop all" : "Loop one"); } },
      { label: `Shuffle: ${queue.shuffle ? "On" : "Off"}`, icon: "shuffle", hint: "R", onClick: () => { const on = videoQueue.toggleShuffle(); showOsd(on ? "Shuffle on" : "Shuffle off"); } },
      {
        label: `Sleep timer: ${sleepTimer.label()}`, icon: "moon",
        sub: [
          { label: "Off", onClick: () => { sleepTimer.disarm(); showOsd("Sleep timer off"); } },
          { label: "15 minutes", onClick: () => { sleepTimer.arm(15); showOsd("Sleep in 15 min"); } },
          { label: "30 minutes", onClick: () => { sleepTimer.arm(30); showOsd("Sleep in 30 min"); } },
          { label: "60 minutes", onClick: () => { sleepTimer.arm(60); showOsd("Sleep in 60 min"); } },
          { label: "After this video", onClick: () => { sleepTimer.armEndOfTrack(); showOsd("Stopping after this video"); } },
        ],
      },
      { sep: true },
      { label: "Take snapshot", icon: "image", hint: "T", onClick: snapshot },
      { label: "Picture-in-picture", icon: "pip", onClick: () => void togglePip(), disabled: isMpv },
      { label: onTop ? "Always on top: On" : "Always on top", icon: "pin", onClick: () => void toggleOnTop() },
      { label: fs ? "Exit fullscreen" : "Fullscreen", icon: fs ? "exitFullscreen" : "fullscreen", hint: "F", onClick: toggleFullscreen },
      { sep: true },
      { label: "Stats for nerds", icon: "info", hint: "I", onClick: () => setShowStats((s) => !s) },
      { label: "Keyboard shortcuts", icon: "list", hint: "?", onClick: () => window.dispatchEvent(new CustomEvent("omp:show-keys")) },
    ], title);
  };

  const queueItemMenu = (e: React.MouseEvent, v: VideoItem, i: number) => {
    e.preventDefault();
    e.stopPropagation();
    openContextMenu(e.clientX, e.clientY, [
      { label: "Play now", icon: "play", onClick: () => videoQueue.playAt(i) },
      { sep: true },
      { label: "Move up", onClick: () => videoQueue.move(i, -1), disabled: i === 0 },
      { label: "Move down", onClick: () => videoQueue.move(i, 1), disabled: i === queue.items.length - 1 },
      { label: "Remove", icon: "trash", danger: true, onClick: () => videoQueue.remove(i) },
      { sep: true },
      { label: "Clear queue (keep current)", onClick: () => videoQueue.clearExceptCurrent() },
      { label: "Restore default queue", onClick: () => videoQueue.restoreDefaults() },
      { sep: true },
      { label: "Copy title", onClick: () => { void navigator.clipboard?.writeText(v.title); toast("Title copied", "ok"); } },
    ], v.title);
  };

  // video transform + filters — the filter string is ONLY applied when the
  // user actually changed something; a constant filter (even at neutral
  // values) forces Chromium to re-process every frame → the 48% CPU case
  const adjustOn = adjust.brightness !== 100 || adjust.contrast !== 100 || adjust.saturate !== 100 || adjust.hue !== 0;
  const filterStr = !isMpv && adjustOn
    ? `brightness(${adjust.brightness}%) contrast(${adjust.contrast}%) saturate(${adjust.saturate}%) hue-rotate(${adjust.hue}deg)`
    : undefined;
  const quality = !isMpv ? videoRef.current?.getVideoPlaybackQuality?.() : undefined;

  const audioTracks = tracks.filter((t) => t.type === "audio");

  return (
    <div className={`player-shell ${fs && fsIdle ? "fs-idle" : ""}`} data-engine={isMpv ? "mpv" : "web"} data-playing={playing ? "1" : "0"}>
      <div className="player-wrap" style={{ flex: 1, display: "flex", minHeight: 0 }}>
        <div
          className="player-stage"
          ref={stageRef}
          onContextMenu={(e) => { e.preventDefault(); stageMenu(e.clientX, e.clientY); }}
          onDoubleClick={toggleFullscreen}
        >
          {isMpv ? null : (
            <video
              key={`${src}#${vidRetry}`}
              ref={videoRef}
              src={src}
              autoPlay
              playsInline
              data-aspect={aspect}
              style={{ transform: `scale(${zoom}) rotate(${rotation}deg)`, filter: filterStr }}
              onClick={togglePlay}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onTimeUpdate={(e) => {
              const v = e.currentTarget;
              // A-B loop enforcement
              if (loopB !== null && v.currentTime >= loopB) {
                void robustSeek(v, loopA ?? 0, src);
              }
              clock.set(v.currentTime);
              syncChapter(v.currentTime);
              const now = Date.now();
              if (!custom.url && now - lastSave.current > 2000) {
                lastSave.current = now;
                saveProgress(vid.id, v.currentTime, v.duration);
              }
              // Phase 2: real library progress (external/library files)
              if (custom.path && now - lastLibNote.current > 4000) {
                lastLibNote.current = now;
                void libNote(custom.path, v.currentTime, v.duration || 0);
              }
            }}
            onProgress={() => {
              const v = videoRef.current;
              if (!v || !v.buffered.length || !Number.isFinite(v.duration) || v.duration <= 0) return;
              // v0.18.0 — quantized to whole percents: progress events arrive
              // several times a second, and a sub-percent state change used to
              // re-render the whole Player for an invisible update
              const next = Math.round((v.buffered.end(v.buffered.length - 1) / v.duration) * 100);
              setBufferedPct((cur) => (Math.abs(cur - next) >= 1 ? next : cur));
            }}
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              v.volume = vol > 1 ? 1 : vol;
              v.playbackRate = rate;
              setDur(v.duration || 0);
              if (!custom.url) {
                const p = loadProgress()[vid.id];
                if (p && p.t > 3 && pct(p.t, p.d) < 97) {
                  void robustSeek(v, p.t, src);
                  toast(`Resumed at ${fmtTime(p.t)}`, "info");
                }
                pushHistory({ id: vid.id, kind: "video", name: vid.title, at: Date.now(), thumb: vid.poster });
              } else if (custom.startAt && custom.startAt > 3) {
                // library/external file — resume where the SQLite library says
                void robustSeek(v, custom.startAt, src);
                toast(`Resumed at ${fmtTime(custom.startAt)}`, "info");
                if (custom.path) void libNotePlay(custom.path);
              }
            }}
            onEnded={() => {
              if (custom.url) {
                if (custom.path) void libNote(custom.path, 0, dur || 0);
                return;
              }
              // sleep timer "stop after this video" — hold instead of advancing
              if (sleepTimer.consumeEndHold()) { setPlaying(false); return; }
              if (queue.repeat === "one") {
                const v = videoRef.current;
                if (v) { void robustSeek(v, 0, src); void v.play(); }
                return;
              }
              saveProgress(vid.id, 0, 0);
              const nxt = videoQueue.next(false);
              if (!nxt) setPlaying(false);
            }}
            onError={() => {
              // v0.15.0 — honest rescue card instead of a silent black stage
              setVidErr(true);
              toast("This format needs the mpv engine — repair below or switch in Settings → Playback engine", "info");
            }}
          >
            {subs && !custom.url && (
              <track kind="subtitles" src="./media/sample-subs.vtt" srcLang="en" label="English" default />
            )}
          </video>
          )}

          {/* v0.15.0 — decode rescue card: when the built-in view can't play a
              file (engine down + unsupported codec), say so and offer real
              exits: repair the native engine, copy diagnostics, or retry. */}
          {!isMpv && vidErr && (
            <div className="ply-err">
              <span className="icon-btn lg" style={{ background: "var(--accent-dim)", color: "var(--accent)", borderRadius: 99 }}>
                <Icon name="film" size={24} />
              </span>
              <div className="ply-err-t">This file can't decode in the built-in view</div>
              <div className="ply-err-s">
                The native engine on this PC is down — repair it and OMP plays
                everything (MKV, HEVC, AVI, whatever).
              </div>
              <div className="ply-err-row">
                <button
                  className="btn accent"
                  onClick={() => {
                    toast("Engine repair started — watch the progress here and in Settings", "info");
                    void invoke<boolean>("omp_repair_download", { kind: "engine" })
                      .then((ok) => {
                        if (ok) { toast("Engine repaired — try the video again", "ok"); setVidRetry((n) => n + 1); }
                      })
                      .catch(() => toast("Repair could not start — check your connection", "err"));
                  }}
                >
                  <Icon name="restore" size={15} /> Repair engine
                </button>
                <button
                  className="btn"
                  onClick={async () => {
                    try {
                      // v0.15.3 — the full flight-recorder report, plain text
                      const text = (await invoke<string>("omp_diag_pack")) ?? "";
                      await navigator.clipboard.writeText(text);
                      toast("Diagnostics copied — paste them to the bot", "ok");
                    } catch { toast("Copy failed", "err"); }
                  }}
                >
                  <Icon name="info" size={15} /> Copy diagnostics
                </button>
                <button className="btn" onClick={() => { setVidErr(false); setVidRetry((n) => n + 1); }}>
                  <Icon name="rotate" size={15} /> Try again
                </button>
              </div>
            </div>
          )}

          {!playing && !vidErr && (
            <button className="stage-big-play" onClick={togglePlay} aria-label="Play">
              <Icon name="play" />
            </button>
          )}

          {audioState.track && !custom.url && (
            <div className="audio-note">
              <Icon name="music" size={15} />
              <span><b>{audioState.track.title}</b> is playing in the background</span>
              <button className="btn sm" onClick={() => { stopSession(); setTakeover((t) => t + 1); }}>
                Stop &amp; play video
              </button>
            </div>
          )}

          <div className={`pc-title ${fsIdle && playing ? "hide" : ""}`}>
            <span className="chip"><Icon name="film" /> {title}</span>
          </div>

          {osd && <div key={osd.id} className="osd">{osd.msg}</div>}

          {showStats && (
            <div className="stats">
              <div><b>{title}</b></div>
              <div>Engine&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;{isMpv ? `mpv (libmpv${eng.version ? ` ${eng.version}` : ""})` : "WebView2"}</div>
              {isMpv && engStats && (
                <>
                  <div>Decode&nbsp;&nbsp;&nbsp;&nbsp;{engStats.hwdec && engStats.hwdec !== "no"
                    ? <span style={{ color: "#3fd68f" }}>hardware · {engStats.hwdec}</span>
                    : <span style={{ color: "#ffb454" }}>software (slower — enable HW accel in Settings)</span>}</div>
                  <div>Renderer&nbsp;&nbsp;&nbsp;{engStats.vo || "?"}</div>
                  <div>FPS&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;{engStats.fps > 0 ? `${engStats.fps.toFixed(2)} container` : "?"}{engStats.vf_fps > 0 ? ` · ${engStats.vf_fps.toFixed(1)} rendered` : ""}</div>
                  <div>Dropped&nbsp;&nbsp;&nbsp;{engStats.dropped}</div>
                  <div>A/V sync&nbsp;&nbsp;{engStats.avsync.toFixed(3)}s{engStats.bitrate > 0 ? ` · ${engStats.bitrate.toFixed(0)} kbps` : ""}</div>
                </>
              )}
              <div>Resolution&nbsp;&nbsp;{isMpv ? (dims ? `${dims.w}×${dims.h}` : "?") : `${videoRef.current?.videoWidth ?? "?"}×${videoRef.current?.videoHeight ?? "?"}`}</div>
              <div>Position&nbsp;&nbsp;&nbsp;&nbsp;{fmtTime(clock.now())} / {fmtTime(dur)} ({Math.round(pct(clock.now(), dur))}%)</div>
              <div>Speed · Vol&nbsp;&nbsp;{rate}× · {Math.round(vol * 100)}%</div>
              <div>Buffered&nbsp;&nbsp;&nbsp;{isMpv ? "native demuxer" : `${Math.round(bufferedPct)}%`}</div>
              {quality && <div>Frames&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;{quality.totalVideoFrames} decoded · {quality.droppedVideoFrames} dropped</div>}
              <div>Loop&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;{loopA !== null ? `A-B (${fmtTime(loopA)}–${fmtTime(loopB ?? dur)})` : queue.repeat}</div>
              {curChapter >= 0 && chapters[curChapter] && (
                <div>Chapter&nbsp;&nbsp;&nbsp;&nbsp;{curChapter + 1} / {chapters.length}{chapters[curChapter].title ? ` · ${chapters[curChapter].title}` : ""}</div>
              )}
              <div>Bookmarks&nbsp;&nbsp;{bookmarks.length}</div>
              {sleep.mode !== "off" && <div>Sleep&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;{sleepTimer.label()}</div>}
              <div className="stats-src">{loadSrc}</div>
            </div>
          )}

          {adjustOpen && (
            <div className="adjust-panel">
              <div className="ap-head">
                <span>Video adjustments</span>
                <button className="icon-btn sm" onClick={() => setAdjustOpen(false)} aria-label="Close">
                  <Icon name="close" size={13} />
                </button>
              </div>
              {([
                ["brightness", "Brightness", 50, 150],
                ["contrast", "Contrast", 50, 150],
                ["saturate", "Saturation", 0, 200],
                ["hue", "Hue shift", -180, 180],
              ] as const).map(([key, label, min, max]) => (
                <div key={key} className="ap-row">
                  <span className="ap-label">{label}</span>
                  <input
                    type="range" className="slider thin" min={min} max={max}
                    value={adjust[key]}
                    style={{ ["--fill" as string]: `${((adjust[key] - min) / (max - min)) * 100}%` }}
                    onChange={(e) => setAdjust((a) => ({ ...a, [key]: Number(e.target.value) }))}
                  />
                  <span className="ap-val">{adjust[key]}{key === "hue" ? "°" : "%"}</span>
                </div>
              ))}
              <button className="btn sm" style={{ width: "100%", marginTop: 10 }} onClick={() => setAdjust({ brightness: 100, contrast: 100, saturate: 100, hue: 0 })}>
                Reset all
              </button>
            </div>
          )}
        </div>

        {/* queue */}
        {queueOpen && !custom.url && (
          <aside className="player-queue">
            <div className="pq-head">
              <div className="section-label">Queue · {queue.items.length}</div>
              <div className="pq-actions">
                <button
                  className={`icon-btn sm tip ${queue.shuffle ? "on" : ""}`} data-tip="Shuffle (R)" data-tip-up
                  onClick={() => { const on = videoQueue.toggleShuffle(); showOsd(on ? "Shuffle on" : "Shuffle off"); }}
                  aria-label="Shuffle"
                >
                  <Icon name="shuffle" size={15} />
                </button>
                <button
                  className={`icon-btn sm tip ${queue.repeat !== "off" ? "on" : ""}`} data-tip={`Loop: ${queue.repeat} (Shift+L)`} data-tip-up
                  onClick={() => { const m = videoQueue.cycleRepeat(); showOsd(m === "off" ? "Loop off" : m === "all" ? "Loop all" : "Loop one"); }}
                  aria-label="Loop"
                >
                  <Icon name="repeat" size={15} />
                </button>
                <button className="icon-btn sm tip" data-tip="Hide queue (Q)" data-tip-up onClick={() => setQueueOpen(false)} aria-label="Hide queue">
                  <Icon name="close" size={15} />
                </button>
              </div>
            </div>
            {queue.items.map((v, i) => (
              <div
                key={v.id}
                className={`q-item ${i === queue.index ? "on" : ""}`}
                onClick={() => videoQueue.playAt(i)}
                onContextMenu={(e) => queueItemMenu(e, v, i)}
              >
                <div className="q-num">{i + 1}</div>
                <div className="q-thumb">{v.poster ? <img src={v.poster} alt="" loading="lazy" /> : <Icon name="film" />}</div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="q-title">{v.title}</div>
                  <div className="q-meta">{v.duration} · {v.res} · {v.codec}</div>
                </div>
                <div className="q-hover">
                  <button
                    className="icon-btn sm" aria-label="Move up"
                    onClick={(e) => { e.stopPropagation(); videoQueue.move(i, -1); }}
                    disabled={i === 0}
                  >
                    <Icon name="chevronL" size={13} />
                  </button>
                  <button
                    className="icon-btn sm" aria-label="Remove"
                    onClick={(e) => { e.stopPropagation(); videoQueue.remove(i); }}
                  >
                    <Icon name="close" size={13} />
                  </button>
                </div>
                {i === queue.index && <Icon name="play" size={13} />}
              </div>
            ))}
            {queue.items.length === 0 && (
              <div className="empty">
                <Icon name="list" />
                <div className="t">Queue is empty</div>
                <div className="d">Right-click any video on Home to add it, or restore the demo queue.</div>
                <button className="btn sm" onClick={() => videoQueue.restoreDefaults()}>Restore queue</button>
              </div>
            )}
            <div className="side-sep" style={{ margin: "12px 4px" }} />
            <button className="btn sm" style={{ width: "100%" }} onClick={openExternal}>
              <Icon name="plus" size={14} /> Open external file
            </button>
            <div className="pq-hint">Tip: right-click the video for the full menu · <span className="kbd">?</span> for hotkeys</div>
          </aside>
        )}
      </div>

      {/* control bar — only auto-hides while fullscreen; windowed keeps it.
          v0.18.0: the seek row is the ClockTimeLabel + ClockSeekSlider leaves
          — engine ticks repaint THEM, never the Player tree. */}
      <div className={`player-bar ${fs && fsIdle ? "fs-idle" : ""}`}>
        <div className="seek-wrap">
          {isLive ? (
            <>
              <span className="live-chip on" style={{ margin: "0 8px" }}>LIVE</span>
              <ClockTimeLabel dur={dur} scrubVal={null} />
              <span style={{ flex: 1 }} />
              <span className="seek-time right">direct stream</span>
            </>
          ) : (
            <>
          <ClockTimeLabel dur={dur} scrubVal={scrubVal} />
          <ClockSeekSlider
            dur={dur}
            scrubVal={scrubVal}
            bufferedPct={bufferedPct}
            chapters={chapters}
            bookmarks={bookmarks}
            onInput={onSeekInput}
            onCommit={commitSeek}
          />
          <span className="seek-time right">{fmtTime(dur)}</span>
            </>
          )}
        </div>

        <div className="player-controls">
          <button className="icon-btn" onClick={prevVideo} aria-label="Previous (P)"><Icon name="prev" /></button>
          <button className="icon-btn lg" onClick={togglePlay} aria-label={playing ? "Pause (Space)" : "Play (Space)"}>
            <Icon name={playing ? "pause" : "play"} size={22} />
          </button>
          <button className="icon-btn" onClick={() => nextVideo(true)} aria-label="Next (N)"><Icon name="next" /></button>
          <button className="icon-btn tip" data-tip="Frame back (,)" onClick={() => seekBy(-1 / 30)} aria-label="Frame back"><Icon name="stepB" /></button>
          <button className="icon-btn tip" data-tip="Frame forward (.)" onClick={() => seekBy(1 / 30)} aria-label="Frame forward"><Icon name="stepF" /></button>
          {chapters.length > 0 && (
            <>
              <button className="icon-btn tip" data-tip="Previous chapter (PageUp)" onClick={prevChapter} aria-label="Previous chapter"><Icon name="chPrev" /></button>
              <button className="icon-btn tip" data-tip="Next chapter (PageDown)" onClick={nextChapter} aria-label="Next chapter"><Icon name="chNext" /></button>
            </>
          )}
          <button className={`icon-btn tip ${loopA !== null ? "on" : ""}`} data-tip="A-B loop (B)" onClick={abLoop} aria-label="A-B loop"><Icon name="repeat" /></button>
          <button
            className={`icon-btn tip ${queue.repeat !== "off" ? "on" : ""}`}
            data-tip={`Loop: ${queue.repeat} (Shift+L)`}
            onClick={() => { const m = videoQueue.cycleRepeat(); showOsd(m === "off" ? "Loop off" : m === "all" ? "Loop all" : "Loop one"); }}
            aria-label="Loop mode"
          >
            <Icon name="repeat" style={{ transform: queue.repeat === "one" ? "scaleX(-1)" : undefined }} />
          </button>
          <button
            className={`icon-btn tip ${queue.shuffle ? "on" : ""}`} data-tip="Shuffle (R)"
            onClick={() => { const on = videoQueue.toggleShuffle(); showOsd(on ? "Shuffle on" : "Shuffle off"); }}
            aria-label="Shuffle"
          >
            <Icon name="shuffle" />
          </button>

          <div className="pc-grow" />

          <div className="vol-wrap">
            <button className="icon-btn sm" onClick={toggleMute} aria-label="Mute (M)">
              <Icon name={muted || vol === 0 ? "mute" : vol > 1 ? "volume" : "volume"} />
            </button>
            <input
              type="range" className="slider thin" min={0} max={200} value={Math.round(vol * 100)}
              style={{ ["--fill" as string]: `${(vol * 100) / 2}%` }}
              onChange={(e) => setVolume(Number(e.target.value) / 100)}
              aria-label="Volume (boost to 200%)"
            />
            {vol > 1 && <span className="boost-badge">+{Math.round((vol - 1) * 100)}%</span>}
          </div>

          {/* speed menu */}
          <div className="menu-wrap">
            <button
              className={`icon-btn tip ${rate !== 1 ? "on" : ""}`} data-tip="Playback speed ([ ])" data-tip-up
              onClick={() => setMenu(menu === "speed" ? null : "speed")}
              aria-label="Speed"
            >
              <Icon name="gauge" />
            </button>
            {menu === "speed" && (
              <div className="menu up" onMouseLeave={() => setMenu(null)}>
                {[0.25, 0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => (
                  <button key={r} className={`menu-item ${r === rate ? "sel" : ""}`} onClick={() => { setRate(r); setMenu(null); showOsd(`Speed ${r}×`); }}>
                    <span className="grow">{r === 1 ? "Normal" : `${r}×`}</span>
                    {r === rate && <Icon name="check" size={14} />}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* sleep timer menu */}
          <div className="menu-wrap">
            <button
              className={`icon-btn tip ${sleep.mode !== "off" ? "on" : ""}`}
              data-tip={sleep.mode !== "off" ? `Sleep: ${sleepTimer.label()}` : "Sleep timer"} data-tip-up
              onClick={() => setMenu(menu === "sleep" ? null : "sleep")}
              aria-label="Sleep timer"
            >
              <Icon name="moon" />
            </button>
            {menu === "sleep" && (
              <div className="menu up" onMouseLeave={() => setMenu(null)}>
                {[
                  { id: "off", label: "Off", run: () => sleepTimer.disarm() },
                  { id: "15", label: "15 minutes", run: () => sleepTimer.arm(15) },
                  { id: "30", label: "30 minutes", run: () => sleepTimer.arm(30) },
                  { id: "60", label: "60 minutes", run: () => sleepTimer.arm(60) },
                  { id: "end", label: "After this video", run: () => sleepTimer.armEndOfTrack() },
                ].map((o) => {
                  const sel = o.id === "off" ? sleep.mode === "off" : o.id === "end" ? sleep.mode === "end" : sleep.mode === "minutes" && Math.abs(sleep.remainingMs / 60_000 - Number(o.id)) < 0.5;
                  return (
                    <button key={o.id} className={`menu-item ${sel ? "sel" : ""}`} onClick={() => { o.run(); setMenu(null); }}>
                      <span className="grow">{o.label}</span>{sel && <Icon name="check" size={14} />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* subtitles menu */}
          <div className="menu-wrap">
            <button
              className={`icon-btn tip ${subs ? "on" : ""}`} data-tip="Subtitles (C)" data-tip-up
              onClick={() => setMenu(menu === "subs" ? null : "subs")}
              aria-label="Subtitles"
            >
              <Icon name="cc" />
            </button>
            {menu === "subs" && (
              <div className="menu up" onMouseLeave={() => setMenu(null)}>
                <button className={`menu-item ${!subs ? "sel" : ""}`} onClick={() => { setSubs(false); if (isMpv) void invoke("mpv_sub_visibility", { v: false }); setMenu(null); }}>
                  <span className="grow">Off</span>{!subs && <Icon name="check" size={14} />}
                </button>
                {!isMpv && !custom.url && (
                  <button className={`menu-item ${subs ? "sel" : ""}`} onClick={() => { setSubs(true); setMenu(null); }}>
                    <span className="grow">English (sample.vtt)</span>{subs && <Icon name="check" size={14} />}
                  </button>
                )}
                {isMpv && tracks.filter((t) => t.type === "sub").map((t) => (
                  <button
                    key={t.id} className="menu-item"
                    onClick={() => { void invoke("mpv_set_track", { kind: "sid", id: t.id }); setSubs(true); setMenu(null); }}
                  >
                    <span className="grow">{t.title || t.lang || `Track ${t.id}`}{t.codec ? ` (${t.codec})` : ""}</span>
                  </button>
                ))}
                <div className="menu-sep" />
                <button className="menu-item" onClick={() => { bumpSubDelay(-0.5); setMenu(null); }}>
                  <span className="grow">Delay −0.5s</span><span className="kbd">G</span>
                </button>
                <button className="menu-item" onClick={() => { bumpSubDelay(0.5); setMenu(null); }}>
                  <span className="grow">Delay +0.5s</span><span className="kbd">H</span>
                </button>
                <div className="menu-sep" />
                <button className="menu-item" onClick={() => { void loadSubFile(); setMenu(null); }}>
                  <Icon name="plus" size={14} /><span className="grow">Load file…</span>
                </button>
              </div>
            )}
          </div>

          {/* audio tracks */}
          <div className="menu-wrap">
            <button className="icon-btn tip" data-tip="Audio" data-tip-up onClick={() => setMenu(menu === "audio" ? null : "audio")} aria-label="Audio">
              <Icon name="list" />
            </button>
            {menu === "audio" && (
              <div className="menu up" onMouseLeave={() => setMenu(null)}>
                {isMpv && audioTracks.length > 0 ? (
                  audioTracks.map((t) => (
                    <button key={t.id} className="menu-item" onClick={() => { void invoke("mpv_set_track", { kind: "aid", id: t.id }); setMenu(null); }}>
                      <span className="grow">{t.title || t.lang || `Track ${t.id + 1}`}{t.codec ? ` (${t.codec})` : ""}{t.default ? " · default" : ""}</span>
                    </button>
                  ))
                ) : isMpv ? (
                  <button className="menu-item" disabled><span className="grow">No audio tracks detected</span></button>
                ) : (
                  <button className="menu-item sel">
                    <span className="grow">Default (AAC 2.0)</span><Icon name="check" size={14} />
                  </button>
                )}
                <div className="menu-sep" />
                <button className="menu-item" onClick={() => { bumpAudioDelay(0.5); setMenu(null); }}>
                  <span className="grow">Audio delay +0.5s</span><span className="kbd">Alt+K</span>
                </button>
                <button className="menu-item" onClick={() => { bumpAudioDelay(-0.5); setMenu(null); }}>
                  <span className="grow">Audio delay −0.5s</span><span className="kbd">Alt+J</span>
                </button>
                {!isMpv && (
                  <button className="menu-item" onClick={() => toast("Multi-track audio lives on the mpv engine — switch in Settings", "info")}>
                    <span className="grow">External audio…</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* v0.17.0 — chapters (embedded, mpv engine) */}
          {chapters.length > 0 && (
            <div className="menu-wrap">
              <button
                className="icon-btn tip"
                data-tip="Chapters (PageUp/PageDown)" data-tip-up
                onClick={() => setMenu(menu === "chapters" ? null : "chapters")}
                aria-label="Chapters"
              >
                <Icon name="book" />
              </button>
              {menu === "chapters" && (
                <div className="menu up menu-scroll" onMouseLeave={() => setMenu(null)}>
                  {chapters.map((c, i) => (
                    <button key={i} className={`menu-item ${i === curChapter ? "sel" : ""}`} onClick={() => { chapterTo(i); setMenu(null); }}>
                      <span className="grow">{c.title || `Chapter ${i + 1}`}</span>
                      <span className="kbd">{fmtTime(c.time)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* v0.17.0 — bookmarks (save-this-spot pins) */}
          <div className="menu-wrap">
            <button
              className={`icon-btn tip ${bookmarks.length > 0 ? "on" : ""}`}
              data-tip="Bookmarks (Ctrl+B)" data-tip-up
              onClick={() => setMenu(menu === "bm" ? null : "bm")}
              aria-label="Bookmarks"
            >
              <Icon name="bookmark" />
            </button>
            {menu === "bm" && (
              <div className="menu up menu-scroll" onMouseLeave={() => setMenu(null)}>
                <button className="menu-item" onClick={() => { addBm(); setMenu(null); }}>
                  <span className="grow">Add at {fmtTime(clock.now())}</span><span className="kbd">Ctrl+B</span>
                </button>
                {bookmarks.length > 0 && <div className="menu-sep" />}
                {bookmarks.map((b) => (
                  <button key={b.at} className="menu-item" onClick={() => { doSeek(b.t); setMenu(null); }}>
                    <Icon name="bookmark" size={13} />
                    <span className="grow">{fmtTime(b.t)}</span>
                    <span
                      className="icon-btn sm"
                      role="button"
                      aria-label="Remove bookmark"
                      onClick={(e) => { e.stopPropagation(); delBm(b.at); }}
                    >
                      <Icon name="close" size={12} />
                    </span>
                  </button>
                ))}
                {bookmarks.length > 0 && (
                  <>
                    <div className="menu-sep" />
                    <button className="menu-item" onClick={() => { clearBms(); setMenu(null); }}>
                      <span className="grow">Clear all</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          <button
            className={`icon-btn tip ${queueOpen && !custom.url ? "on" : ""}`}
            data-tip="Queue (Q)" data-tip-up
            onClick={() => setQueueOpen((o) => !o)}
            aria-label="Toggle queue"
          >
            <Icon name="list" />
          </button>
          {!isMpv && (
            <button className={`icon-btn tip ${pip ? "on" : ""}`} data-tip="Picture-in-picture" data-tip-up onClick={() => void togglePip()} aria-label="Picture in picture">
              <Icon name="pip" />
            </button>
          )}
          <button
            className={`icon-btn tip ${onTop ? "on" : ""}`}
            data-tip="Always on top" data-tip-up
            onClick={() => void toggleOnTop()}
            aria-label="Always on top"
          >
            <Icon name="pin" />
          </button>
          <button className="icon-btn tip" data-tip={fs ? "Exit fullscreen (F)" : "Fullscreen (F)"} data-tip-up onClick={toggleFullscreen} aria-label="Fullscreen">
            <Icon name={fs ? "exitFullscreen" : "fullscreen"} />
          </button>
        </div>
      </div>

      {/* jump to time */}
      {jumpOpen && (
        <div className="overlay" onClick={() => setJumpOpen(false)}>
          <div className="modal" style={{ maxWidth: 340 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <div className="modal-title">Jump to time</div>
              <button className="icon-btn" onClick={() => setJumpOpen(false)} aria-label="Close"><Icon name="close" /></button>
            </div>
            <div className="modal-body">
              <input
                className="input" autoFocus placeholder="mm:ss or seconds — e.g. 1:30"
                defaultValue={fmtTime(clock.now())}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  const raw = e.currentTarget.value.trim();
                  if (dur <= 0) return;
                  const m = raw.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})$/) || (raw.match(/^\d+(\.\d+)?$/) ? [null, null, null, raw] : null);
                  let t = -1;
                  if (m) {
                    if (m[1] != null) t = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
                    else if (m[2] != null) t = Number(m[2]) * 60 + Number(m[3]);
                    else t = Number(m[3]);
                  }
                  if (Number.isFinite(t) && t >= 0) {
                    doSeek(clamp(t, 0, Math.max(0, dur - 0.05)));
                    setJumpOpen(false);
                  } else toast("Could not read that time — try 1:30", "err");
                }}
              />
              <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 8 }}>
                Duration {fmtTime(dur)} · press Enter to jump
              </div>
            </div>
            <div className="modal-foot">
              <button className="btn" onClick={() => setJumpOpen(false)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
