// v0.18.0 — ULTRA SMOOTH: the playback clock moves OUT of React state.
//
// The engines emit a position tick ~4×/second (mpv pump, WebView timeupdate).
// Feeding that into a useState hook re-rendered the entire Player — ~1700
// lines of component tree, the queue sidebar, every control button — several
// times a second, forever, just to move a fill bar and a time label.
//
// The clock is a module-level store instead: writes are coalesced into one
// requestAnimationFrame flush, and only the leaves that subscribe (the seek
// slider fill, the time label) touch the DOM again. Everything else in the
// Player holds perfectly still while the video plays.

type Listener = () => void;

let t = 0;
let raf = 0;
const subs = new Set<Listener>();

function flush() {
  raf = 0;
  subs.forEach((f) => f());
}

function schedule() {
  if (raf || subs.size === 0) return;
  raf = requestAnimationFrame(flush);
}

export const clock = {
  /** current playback position in seconds */
  get time() {
    return t;
  },
  /** engine tick — N writes per frame collapse into one subscriber flush */
  set(next: number) {
    if (Number.isFinite(next) && next >= 0) t = next;
    schedule();
  },
  /** read without subscribing — event handlers, menus opening, A-B loop */
  now() {
    return t;
  },
  sub(f: Listener) {
    subs.add(f);
    schedule();
    return () => {
      subs.delete(f);
      if (subs.size === 0 && raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };
  },
};
