// v0.17.0 — ULTRA: per-video bookmarks. Timestamped "save this spot" pins
// that live in localStorage, keyed by the same identity the progress store
// uses (library id for the demo queue, file path for external files). The
// Player draws them as dots on the seek bar and jumps with one tap.

export type BM = { t: number; at: number }; // t = media seconds, at = identity

const KEY = "omp.bookmarks.v1";
const MAX_PER_VIDEO = 50;
const MAX_KEYS = 200; // prune the oldest entries when the map gets huge

type BMMap = Record<string, BM[]>;

function load(): BMMap {
  try {
    const m = JSON.parse(localStorage.getItem(KEY) || "{}");
    return m && typeof m === "object" ? (m as BMMap) : {};
  } catch {
    return {};
  }
}

function persist(m: BMMap) {
  try {
    // prune by insertion order when the map outgrows the cap — bookmarks are
    // a convenience, never a storage risk
    const keys = Object.keys(m);
    if (keys.length > MAX_KEYS) {
      for (const k of keys.slice(0, keys.length - MAX_KEYS)) delete m[k];
    }
    localStorage.setItem(KEY, JSON.stringify(m));
  } catch { /* storage full — bookmarks are best-effort */ }
}

export function listBookmarks(key: string): BM[] {
  if (!key) return [];
  const b = load()[key];
  return Array.isArray(b) ? b : [];
}

/** Add a bookmark at `t` (media seconds). Returns the stored entry. */
export function addBookmark(key: string, t: number): BM {
  const entry: BM = { t: Math.max(0, Math.round(t * 100) / 100), at: Date.now() };
  const m = load();
  const list = (m[key] || []).filter((b) => Math.abs(b.t - entry.t) > 1.5); // dedupe ±1.5s
  list.push(entry);
  list.sort((a, b) => a.t - b.t);
  m[key] = list.slice(-MAX_PER_VIDEO);
  persist(m);
  return entry;
}

export function removeBookmark(key: string, at: number) {
  const m = load();
  m[key] = (m[key] || []).filter((b) => b.at !== at);
  if (!m[key]?.length) delete m[key];
  persist(m);
}

export function clearBookmarks(key: string) {
  const m = load();
  delete m[key];
  persist(m);
}
