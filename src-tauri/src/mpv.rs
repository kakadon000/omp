// OMP — Open Media Player · native playback engine (libmpv)
//
// Architecture (spec: "keep native mpv integration inside a dedicated module"):
//   * mpv-2.dll is loaded at RUNTIME (GetProcAddress) — no link-time deps,
//     and the app still runs (WebView2 engine fallback) when the DLL is absent.
//   * Video renders into a child HWND owned by the main window, kept BELOW the
//     transparent webview — so HTML controls/overlays draw on top of real video,
//     and all input stays in the webview (zero hit-test tricks needed).
//   * One background thread pumps mpv events (time-pos throttled to ~4 Hz) and
//     forwards them to the UI as `omp://mpv` Tauri events.

#![allow(non_snake_case, non_camel_case_types)]

use std::ffi::{c_char, c_void, CString};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

/* ------------------------------------------------------------------ */
/* Win32 — minimal FFI, no external crates                             */
/* ------------------------------------------------------------------ */

type HWND = isize;
type HMODULE = isize;
type WNDPROC = unsafe extern "system" fn(HWND, u32, usize, isize) -> isize;

const WS_CHILD: u32 = 0x4000_0000;
const WS_CLIPSIBLINGS: u32 = 0x0400_0000;
const SWP_NOSIZE: u32 = 0x0001;
const SWP_NOMOVE: u32 = 0x0002;
const SWP_NOACTIVATE: u32 = 0x0010;
const SWP_NOZORDER: u32 = 0x0004;
const SW_SHOW: i32 = 5;
const SW_HIDE: i32 = 0;
const HWND_BOTTOM: HWND = 1;

#[repr(C)]
struct WNDCLASSW {
    style: u32,
    lpfnWndProc: WNDPROC,
    cbClsExtra: i32,
    cbWndExtra: i32,
    hInstance: HMODULE,
    hIcon: isize,
    hCursor: isize,
    hbrBackground: isize,
    lpszMenuName: *const u16,
    lpszClassName: *const u16,
}

#[link(name = "user32")]
extern "system" {
    fn RegisterClassW(cls: *const WNDCLASSW) -> u16;
    fn CreateWindowExW(
        ex: u32, class: *const u16, name: *const u16, style: u32,
        x: i32, y: i32, w: i32, h: i32,
        parent: HWND, menu: isize, inst: HMODULE, param: *mut c_void,
    ) -> HWND;
    fn DestroyWindow(h: HWND) -> i32;
    fn ShowWindow(h: HWND, cmd: i32) -> i32;
    fn SetWindowPos(h: HWND, after: HWND, x: i32, y: i32, w: i32, hh: i32, flags: u32) -> i32;
    fn DefWindowProcW(h: HWND, msg: u32, wp: usize, lp: isize) -> isize;
}

#[link(name = "gdi32")]
extern "system" {
    fn GetStockObject(i: i32) -> isize;
}

#[link(name = "kernel32")]
extern "system" {
    fn GetModuleHandleW(name: *const u16) -> HMODULE;
    fn LoadLibraryW(name: *const u16) -> HMODULE;
    fn FreeLibrary(m: HMODULE) -> i32;
    fn GetProcAddress(m: HMODULE, name: *const u8) -> *mut c_void;
}

unsafe extern "system" fn surf_proc(h: HWND, msg: u32, wp: usize, lp: isize) -> isize {
    DefWindowProcW(h, msg, wp, lp)
}

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Create the mpv child window (MUST run on the main thread).
unsafe fn create_surface(parent: HWND, class_atom: &str) -> Result<HWND, String> {
    static REGISTERED: OnceLock<()> = OnceLock::new();
    let class_w = to_wide(class_atom);
    if REGISTERED.set(()).is_ok() {
        let inst = GetModuleHandleW(std::ptr::null());
        let cls = WNDCLASSW {
            style: 0,
            lpfnWndProc: surf_proc,
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: inst,
            hIcon: 0,
            hCursor: 0,
            hbrBackground: GetStockObject(4), // BLACK_BRUSH — no white flash
            lpszMenuName: std::ptr::null(),
            lpszClassName: class_w.as_ptr(),
        };
        if RegisterClassW(&cls) == 0 {
            return Err("RegisterClassW failed".into());
        }
    }
    let hwnd = CreateWindowExW(
        0,
        class_w.as_ptr(),
        class_w.as_ptr(),
        WS_CHILD | WS_CLIPSIBLINGS, // created hidden; shown on first rect
        0, 0, 1, 1,
        parent,
        0,
        GetModuleHandleW(std::ptr::null()),
        std::ptr::null_mut(),
    );
    if hwnd == 0 {
        return Err("CreateWindowExW failed".into());
    }
    // park the video surface BELOW the webview so HTML overlays draw on top
    SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    Ok(hwnd)
}

/* ------------------------------------------------------------------ */
/* libmpv — runtime-loaded C API                                       */
/* ------------------------------------------------------------------ */

type MpvHandle = c_void;

// mpv_format values
const FMT_STRING: i32 = 1;
const FMT_FLAG: i32 = 3;
const FMT_DOUBLE: i32 = 5;

// mpv_event_id values we care about
const EV_SHUTDOWN: i32 = 1;
const EV_END_FILE: i32 = 7;
const EV_FILE_LOADED: i32 = 8;
const EV_PROPERTY_CHANGE: i32 = 22;

#[repr(C)]
struct MpvEvent {
    event_id: i32,
    error: i32,
    reply_userdata: u64,
    data: *mut c_void,
}

#[repr(C)]
struct MpvEventProperty {
    name: *const c_char,
    format: i32,
    data: *mut c_void,
}

pub(crate) struct MpvApi {
    create: unsafe extern "C" fn() -> *mut MpvHandle,
    initialize: unsafe extern "C" fn(*mut MpvHandle) -> i32,
    terminate_destroy: unsafe extern "C" fn(*mut MpvHandle),
    set_option_string: unsafe extern "C" fn(*mut MpvHandle, *const c_char, *const c_char) -> i32,
    set_property_string: unsafe extern "C" fn(*mut MpvHandle, *const c_char, *const c_char) -> i32,
    get_property_string: unsafe extern "C" fn(*mut MpvHandle, *const c_char, *mut *mut c_char) -> i32,
    free: unsafe extern "C" fn(*mut c_void),
    command: unsafe extern "C" fn(*mut MpvHandle, *const *const c_char) -> i32,
    observe_property: unsafe extern "C" fn(*mut MpvHandle, u64, *const c_char, i32) -> i32,
    wait_event: unsafe extern "C" fn(*mut MpvHandle, f64) -> *mut MpvEvent,
    wakeup: unsafe extern "C" fn(*mut MpvHandle),
    error_string: unsafe extern "C" fn(i32) -> *const c_char,
    client_api_version: unsafe extern "C" fn() -> u32,
}

/// v0.9.0 — the engine loader is now defensive end to end.
///
/// WHY: on some machines a DLL that merely shares the name `mpv-2.dll`
/// (a stale copy in a PATH directory, a security shim, an old partial
/// install) is found FIRST by the bare-name LoadLibrary search. The old
/// loader trusted it blindly — no symbol check — and when that file turned
/// out to have no mpv exports, the engine stayed dead for the whole app
/// (videos, IPTV, radio, thumbnails) while diagnostics reported the
/// misleading "DLL found but did not initialise".
///
/// NOW: the bundled copy (exe_dir\resources\mpv-2.dll) is tried FIRST and
/// EVERY candidate must actually export the mpv API before it is accepted.
/// A rejected module is freed and the next candidate is tried; every
/// attempt is logged for the Settings diagnostics card.
pub(crate) struct LoadReport {
    pub api: Option<MpvApi>,
    /// the candidate that was accepted ("" when none)
    pub dll_path: String,
    /// one human-readable line per candidate, for the diagnostics card
    pub attempts: Vec<String>,
    /// last LoadLibraryW winerror (0 = ok)
    pub last_error: u32,
}

/// v0.9.1 — the most recent loader trail, readable from omp_health so the
/// Settings repair center can show WHY the engine did not load.
static LAST_ATTEMPTS: Mutex<Vec<String>> = Mutex::new(Vec::new());

pub(crate) fn last_attempts() -> Vec<String> {
    LAST_ATTEMPTS.lock().map(|g| g.clone()).unwrap_or_default()
}

fn record_attempts(rep: &LoadReport) {
    if let Ok(mut g) = LAST_ATTEMPTS.lock() {
        *g = rep.attempts.clone();
    }
}

unsafe fn load_api_logged() -> LoadReport {
    let mut rep = LoadReport {
        api: None,
        dll_path: String::new(),
        attempts: Vec::new(),
        last_error: 0,
    };
    let mut candidates: Vec<String> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // the AUTHORITATIVE copy: whatever this exact install shipped
            candidates.push(dir.join(r"resources\mpv-2.dll").to_string_lossy().into_owned());
            candidates.push(dir.join("mpv-2.dll").to_string_lossy().into_owned());
        }
    }
    // v0.9.1 — the self-repaired copy (Settings repair center downloads the
    // official build here when the install dir is not writable)
    if let Some(ed) = crate::health::engine_dir(None) {
        candidates.push(ed.join("mpv-2.dll").to_string_lossy().into_owned());
    }
    // then the generic search (dev trees, PATH copies)
    candidates.push("mpv-2.dll".to_string());
    candidates.push("libmpv-2.dll".to_string());
    candidates.push("mpv-1.dll".to_string());
    candidates.push("libmpv.dll".to_string());

    for spec in candidates {
        let is_path = spec.contains('\\') || spec.contains('/');
        if is_path && !std::path::Path::new(&spec).is_file() {
            // v0.9.1 — SILENCE HERE WAS A BUG: a missing bundled DLL produced
            // zero trail lines, which read as "loader did nothing". Name the
            // absence so the repair card can tell "file gone (antivirus?)"
            // apart from "file present but refused".
            rep.attempts
                .push(format!("{spec} → not present in this install"));
            continue; // this install layout doesn't exist on this machine
        }
        let wide = to_wide(&spec);
        let h = LoadLibraryW(wide.as_ptr());
        if h == 0 {
            let e = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            rep.last_error = e as u32;
            rep.attempts
                .push(format!("{spec} → load refused by Windows (winerror {e})"));
            continue;
        }
        let has_sym = |n: &str| {
            let mut b = n.as_bytes().to_vec();
            b.push(0);
            !GetProcAddress(h, b.as_ptr()).is_null()
        };
        let required = [
            "mpv_create",
            "mpv_initialize",
            "mpv_terminate_destroy",
            "mpv_set_option_string",
            "mpv_set_property_string",
            "mpv_get_property_string",
            "mpv_free",
            "mpv_command",
            "mpv_observe_property",
            "mpv_wait_event",
            "mpv_wakeup",
            "mpv_error_string",
            "mpv_client_api_version",
        ];
        let missing: Vec<&str> = required.iter().copied().filter(|n| !has_sym(n)).collect();
        if !missing.is_empty() {
            FreeLibrary(h);
            rep.attempts.push(format!(
                "{spec} → loaded but exports no mpv API (foreign or corrupt copy — rejected, {})",
                if missing.len() > 3 {
                    format!("missing {} symbols", missing.len())
                } else {
                    format!("missing: {}", missing.join(", "))
                }
            ));
            continue;
        }
        let m = h;
        let sym = |name: &str| -> Option<*mut c_void> {
            let p = GetProcAddress(m, name.as_bytes().as_ptr());
            if p.is_null() { None } else { Some(p) }
        };
        // every symbol above was verified — transmutes cannot fail here
        let create: unsafe extern "C" fn() -> *mut MpvHandle =
            std::mem::transmute(sym("mpv_create").unwrap_unchecked());
        let initialize: unsafe extern "C" fn(*mut MpvHandle) -> i32 =
            std::mem::transmute(sym("mpv_initialize").unwrap_unchecked());
        let terminate_destroy: unsafe extern "C" fn(*mut MpvHandle) =
            std::mem::transmute(sym("mpv_terminate_destroy").unwrap_unchecked());
        let set_option_string: unsafe extern "C" fn(*mut MpvHandle, *const c_char, *const c_char) -> i32 =
            std::mem::transmute(sym("mpv_set_option_string").unwrap_unchecked());
        let set_property_string: unsafe extern "C" fn(*mut MpvHandle, *const c_char, *const c_char) -> i32 =
            std::mem::transmute(sym("mpv_set_property_string").unwrap_unchecked());
        let get_property_string: unsafe extern "C" fn(*mut MpvHandle, *const c_char, *mut *mut c_char) -> i32 =
            std::mem::transmute(sym("mpv_get_property_string").unwrap_unchecked());
        let free: unsafe extern "C" fn(*mut c_void) =
            std::mem::transmute(sym("mpv_free").unwrap_unchecked());
        let command: unsafe extern "C" fn(*mut MpvHandle, *const *const c_char) -> i32 =
            std::mem::transmute(sym("mpv_command").unwrap_unchecked());
        let observe_property: unsafe extern "C" fn(*mut MpvHandle, u64, *const c_char, i32) -> i32 =
            std::mem::transmute(sym("mpv_observe_property").unwrap_unchecked());
        let wait_event: unsafe extern "C" fn(*mut MpvHandle, f64) -> *mut MpvEvent =
            std::mem::transmute(sym("mpv_wait_event").unwrap_unchecked());
        let wakeup: unsafe extern "C" fn(*mut MpvHandle) =
            std::mem::transmute(sym("mpv_wakeup").unwrap_unchecked());
        let error_string: unsafe extern "C" fn(i32) -> *const c_char =
            std::mem::transmute(sym("mpv_error_string").unwrap_unchecked());
        let client_api_version: unsafe extern "C" fn() -> u32 =
            std::mem::transmute(sym("mpv_client_api_version").unwrap_unchecked());
        rep.attempts.push(format!("{spec} → OK, mpv API verified"));
        rep.dll_path = spec;
        record_attempts(&rep);
        rep.api = Some(MpvApi {
            create,
            initialize,
            terminate_destroy,
            set_option_string,
            set_property_string,
            get_property_string,
            free,
            command,
            observe_property,
            wait_event,
            wakeup,
            error_string,
            client_api_version,
        });
        return rep;
    }
    rep.attempts
        .push("no candidate engine DLL could be verified — open Settings → Engine & tools and hit Repair, or reinstall OMP".into());
    record_attempts(&rep);
    rep
}

unsafe fn load_api() -> Option<MpvApi> {
    load_api_logged().api
}

/// Engine API cache. A Mutex (not OnceLock) so `mpv_retest` can CLEAR it:
/// if the user whitelists the DLL in their antivirus after a failed probe,
/// the next api() call must re-run LoadLibraryW instead of remembering None.
static API: Mutex<Option<Arc<MpvApi>>> = Mutex::new(None);

pub(crate) fn api() -> Option<Arc<MpvApi>> {
    if let Ok(g) = API.lock() {
        if let Some(a) = g.as_ref() {
            return Some(Arc::clone(a));
        }
    }
    let loaded = unsafe { load_api() }.map(Arc::new);
    let mut g = API.lock().ok()?;
    if g.is_none() {
        *g = loaded;
    }
    g.as_ref().map(Arc::clone)
}

/// v0.6.2 — drop the cached probe so the next api() re-probes from scratch.
/// Wired to the Settings "Re-test engine" button.
pub(crate) fn reset_api() {
    if let Ok(mut g) = API.lock() {
        *g = None;
    }
}

fn err_str(a: &MpvApi, code: i32) -> String {
    unsafe {
        let p = (a.error_string)(code);
        if p.is_null() {
            format!("mpv error {code}")
        } else {
            std::ffi::CStr::from_ptr(p).to_string_lossy().into_owned()
        }
    }
}

unsafe fn get_prop_string(a: &MpvApi, h: *mut MpvHandle, name: &str) -> Option<String> {
    let n = CString::new(name).ok()?;
    let mut out: *mut c_char = std::ptr::null_mut();
    if (a.get_property_string)(h, n.as_ptr(), &mut out) == 0 && !out.is_null() {
        let s = std::ffi::CStr::from_ptr(out).to_string_lossy().into_owned();
        (a.free)(out as *mut c_void);
        Some(s)
    } else {
        None
    }
}

unsafe fn set_prop_string(a: &MpvApi, h: *mut MpvHandle, name: &str, value: &str) -> bool {
    let Ok(n) = CString::new(name) else { return false };
    let Ok(v) = CString::new(value) else { return false };
    (a.set_property_string)(h, n.as_ptr(), v.as_ptr()) == 0
}

unsafe fn command(a: &MpvApi, h: *mut MpvHandle, args: &[&str]) -> Result<(), String> {
    let cs: Vec<CString> = args
        .iter()
        .map(|s| CString::new(*s).map_err(|_| "bad arg"))
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;
    let mut ptrs: Vec<*const c_char> = cs.iter().map(|c| c.as_ptr()).collect();
    ptrs.push(std::ptr::null());
    let code = (a.command)(h, ptrs.as_ptr());
    if code == 0 {
        Ok(())
    } else {
        Err(err_str(a, code))
    }
}

/* ------------------------------------------------------------------ */
/* Instance state                                                      */
/* ------------------------------------------------------------------ */

struct Instance {
    h: SendPtr,
    hwnd: HWND,
    shown: bool,
    /// v0.6.2: KIND_VIDEO keeps the embedded surface + GPU VO;
    /// KIND_AUDIO is surface-less (no HWND, vo=null) so audio never
    /// depends on the video pipeline at all.
    kind: u8,
    stop: Arc<AtomicBool>,
    joined: Option<std::thread::JoinHandle<()>>,
}

const KIND_VIDEO: u8 = 0;
const KIND_AUDIO: u8 = 1;

/// mpv handles are documented thread-safe for property/command calls;
/// wrap the raw pointer so the event-pump thread can own a copy.
#[derive(Clone, Copy)]
struct SendPtr(*mut MpvHandle);
unsafe impl Send for SendPtr {}
unsafe impl Sync for SendPtr {}

static MPV: Mutex<Option<Instance>> = Mutex::new(None);

#[derive(Serialize, Clone)]
pub struct Status {
    pub available: bool,
    pub active: bool,
    pub version: Option<String>,
    /// v0.6.2: WHY the last attach failed ("mpv_initialize failed: …") —
    /// surfaces in the UI toast + Settings instead of failing silently.
    pub error: Option<String>,
}

/// "2.3" style libmpv client API version for the UI.
fn api_version_string(v: u32) -> String {
    format!("{}.{}", v / 100, v % 100)
}

/// Resolve a frontend source (relative /media/x.mp4, asset URL, http URL or
/// real path) into something mpv can open: a filesystem path or a stream URL.
fn resolve_media(src: &str) -> String {
    if src.is_empty() {
        return src.to_string();
    }
    if src.starts_with("http://") || src.starts_with("https://") {
        // mpv streams these natively (radio, IPTV, HLS)
        return src.to_string();
    }
    // asset-protocol URL → percent-encoded real path
    let decoded = percent_decode(src.split_once("/").map(|x| x.1).unwrap_or(src));
    let mut candidates: Vec<String> = vec![decoded.clone(), src.to_string()];
    if let Some(base) = src.rsplit(['/', '\\']).next() {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join("resources").join("media").join(base).to_string_lossy().into_owned());
                candidates.push(dir.join("media").join(base).to_string_lossy().into_owned());
            }
        }
        if let Ok(cwd) = std::env::current_dir() {
            candidates.push(cwd.join("public").join("media").join(base).to_string_lossy().into_owned());
            candidates.push(cwd.join("..").join("public").join("media").join(base).to_string_lossy().into_owned());
        }
    }
    for c in &candidates {
        if !c.is_empty() && Path::new(c).is_file() {
            return c.clone();
        }
    }
    src.to_string()
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).ok();
            if let Some(v) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/* ------------------------------------------------------------------ */
/* Event pump thread                                                   */
/* ------------------------------------------------------------------ */

fn pump(h: SendPtr, app: AppHandle, stop: Arc<AtomicBool>) {
    let h = h.0;
    let Some(a) = api() else { return };
    let a = a.as_ref(); // &MpvApi — the Arc stays alive in the shadowed binding
    let mut last_tick = Instant::now() - std::time::Duration::from_secs(1);
    unsafe {
        loop {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            let ev = (a.wait_event)(h, 0.4);
            if ev.is_null() {
                continue;
            }
            let id = (*ev).event_id;
            let data = (*ev).data;
            match id {
                EV_SHUTDOWN => {
                    // v0.6.2: the core is gone — self-remove the stale instance
                    // so mpv_status().active goes false and the next play
                    // cleanly re-attaches (previously the dead instance stayed
                    // registered and every later mpv_load failed forever).
                    let mut drop_hwnd: HWND = 0;
                    if let Ok(mut g) = MPV.lock() {
                        let mine = g.as_ref().map(|i| i.h.0 == h).unwrap_or(false);
                        if mine {
                            drop_hwnd = g.as_ref().map(|i| i.hwnd).unwrap_or(0);
                            *g = None;
                        }
                    }
                    if drop_hwnd != 0 {
                        // the surface was created on the main thread — destroy
                        // it there too (Win32 rule, background threads can't)
                        // (already inside the pump's unsafe block)
                        let _ = app.run_on_main_thread(move || {
                            DestroyWindow(drop_hwnd);
                        });
                    }
                    let _ = app.emit("omp://mpv", serde_json::json!({ "kind": "died" }));
                    break;
                }
                EV_END_FILE => {
                    let reason = if data.is_null() { -1 } else { *(data as *const i32) };
                    // mpv_end_file_reason: 0 = eof · 2 = stop · 3 = quit/replace · 4 = error.
                    // 2 and 3 are ORDINARY transitions (the user pressed Stop,
                    // or a loadfile replace when switching tracks). Surfacing
                    // them as "file-error" (the v0.8.0 behaviour) made every
                    // track change toast "Playback failed: stopped (3)" AND
                    // armed the frontend auto-skip timer — the queue then
                    // machine-gunned through songs 0.7s at a time. Only a
                    // real decode error (4) may surface as an error now;
                    // everything else is a neutral "file-ended".
                    let payload = match reason {
                        0 => serde_json::json!({ "kind": "ended" }),
                        4 => serde_json::json!({ "kind": "file-error", "msg": "the engine could not decode this file" }),
                        _ => serde_json::json!({ "kind": "file-ended", "reason": reason }),
                    };
                    let _ = app.emit("omp://mpv", payload);
                }
                EV_FILE_LOADED => {
                    let dur = get_prop_string(a, h, "duration")
                        .and_then(|s| s.parse::<f64>().ok())
                        .unwrap_or(0.0);
                    let tracks = get_prop_string(a, h, "track-list").unwrap_or_default();
                    let (vw, vh) = get_prop_string(a, h, "video-params")
                        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                        .map(|v| {
                            (
                                v.get("w").and_then(|x| x.as_i64()).unwrap_or(0),
                                v.get("h").and_then(|x| x.as_i64()).unwrap_or(0),
                            )
                        })
                        .unwrap_or((0, 0));
                    // Phase 3: the actual resolved path — lets the audio service
                    // know when a video loadfile took the engine over
                    let path = get_prop_string(a, h, "path").unwrap_or_default();
                    let _ = app.emit(
                        "omp://mpv",
                        serde_json::json!({
                            "kind": "loaded", "d": dur, "tracks": tracks, "vw": vw, "vh": vh,
                            "path": path
                        }),
                    );
                    // pause state requested before load applies now — push it
                    let paused = get_prop_string(a, h, "pause")
                        .map(|s| s == "yes" || s == "true")
                        .unwrap_or(false);
                    let _ = app.emit("omp://mpv", serde_json::json!({ "kind": "pause", "paused": paused }));
                }
                EV_PROPERTY_CHANGE => {
                    if data.is_null() {
                        continue;
                    }
                    let p = data as *const MpvEventProperty;
                    let name = std::ffi::CStr::from_ptr((*p).name).to_string_lossy().into_owned();
                    match (name.as_str(), (*p).format) {
                        ("time-pos", FMT_DOUBLE) => {
                            if last_tick.elapsed().as_millis() >= 250 {
                                last_tick = Instant::now();
                                let t = *((*p).data as *const f64);
                                let _ = app.emit("omp://mpv", serde_json::json!({ "kind": "tick", "t": t }));
                            }
                        }
                        ("pause", FMT_FLAG) => {
                            let paused = *((*p).data as *const i32) != 0;
                            let _ = app.emit("omp://mpv", serde_json::json!({ "kind": "pause", "paused": paused }));
                        }
                        ("duration", FMT_DOUBLE) => {
                            let d = *((*p).data as *const f64);
                            let _ = app.emit("omp://mpv", serde_json::json!({ "kind": "duration", "d": d }));
                        }
                        ("icy-title", FMT_STRING) => {
                            // internet radio now-playing metadata (Phase 3)
                            if !(*p).data.is_null() {
                                let t = std::ffi::CStr::from_ptr((*p).data as *const c_char)
                                    .to_string_lossy()
                                    .into_owned();
                                if !t.is_empty() {
                                    let _ = app.emit("omp://mpv", serde_json::json!({ "kind": "icy", "title": t }));
                                }
                            }
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }
    }
}

/* ------------------------------------------------------------------ */
/* Tauri commands                                                      */
/* ------------------------------------------------------------------ */

fn with_instance<T>(f: impl FnOnce(&Instance, &MpvApi) -> T) -> Option<T> {
    let guard = MPV.lock().ok()?;
    let inst = guard.as_ref()?;
    let a = api()?;
    Some(f(inst, &a))
}

#[tauri::command]
pub fn mpv_status() -> Status {
    let a = api();
    let active = MPV.lock().map(|g| g.is_some()).unwrap_or(false);
    Status {
        available: a.is_some(),
        active,
        version: a.map(|a| unsafe { api_version_string((a.client_api_version)()) }),
        error: None,
    }
}

/// v0.6.2 — Settings "Re-test engine": forget the cached LoadLibrary probe
/// so a repaired environment (DLL whitelisted in antivirus, driver updated,
/// installer re-run) is picked up without restarting OMP.
#[tauri::command]
pub fn mpv_retest() -> bool {
    reset_api();
    api().is_some()
}

#[tauri::command]
pub fn mpv_attach(app: AppHandle, hwdec: Option<String>, show: Option<bool>) -> Status {
    let video = show.unwrap_or(true);
    let mut st = mpv_status();
    if !st.available {
        st.error = Some("The libmpv engine DLL is missing or refused to load in this install".into());
        crate::bootlog::log(&app, "engine", &format!("attach FAILED: {}", st.error.as_deref().unwrap_or("")));
        return st;
    }
    // v0.6.2: the engine is GLOBAL — reconcile the instance KIND with the
    // request. Audio sessions run surface-less (no child HWND, no wid,
    // vo=null): audio never depended on the GPU, so machines whose video VO
    // fails can still play every audio format. A kind mismatch (video
    // requested while an audio instance is live, or the reverse) releases
    // the old instance and rebuilds in the right mode.
    if st.active {
        let want = if video { KIND_VIDEO } else { KIND_AUDIO };
        let have = with_instance(|i, _| i.kind).unwrap_or(want);
        if have == want {
            if video {
                if let Some(hwnd) = with_instance(|i, _| i.hwnd) {
                    unsafe {
                        ShowWindow(hwnd, SW_SHOW);
                    }
                }
                // video is back on screen — same CPU rule as a fresh attach
                crate::set_playback_effects(&app, true);
            }
            return st;
        }
        detach_impl();
        st = mpv_status();
    }

    let app2 = app.clone();

    // video mode parks a child HWND below the webview; audio mode is
    // surface-less (hwnd stays 0)
    let hwnd: HWND = if video {
        let Some(main) = app.get_webview_window("main") else {
            st.error = Some("main window not found".into());
            return st;
        };
        let Ok(parent) = main.hwnd() else {
            st.error = Some("could not read the main window handle".into());
            return st;
        };
        let parent_hwnd = parent.0 as isize;
        // create the child window on the main (event-loop) thread
        let (tx, rx) = std::sync::mpsc::channel();
        let spawn = app.run_on_main_thread(move || unsafe {
            let _ = tx.send(create_surface(parent_hwnd, "OMP_MPV_SURF"));
        });
        if spawn.is_err() {
            st.error = Some("could not schedule the video surface".into());
            return st;
        }
        match rx.recv() {
            Ok(Ok(h)) => h,
            _ => {
                st.error = Some("video surface creation failed".into());
                return st;
            }
        }
    } else {
        0
    };

    let Some(a) = api() else { return st };
    crate::bootlog::log(
        &app,
        "engine",
        &format!(
            "attaching {} engine (safe_video={}, requested hwdec={})",
            if video { "video" } else { "audio" },
            crate::SAFE_VIDEO.load(Ordering::Relaxed),
            hwdec.as_deref().unwrap_or("auto")
        ),
    );
    unsafe {
        let mut h = (a.create)();
        if h.is_null() {
            if hwnd != 0 {
                DestroyWindow(hwnd);
            }
            st.error = Some("mpv_create failed — the DLL loaded but could not build a core".into());
            return st;
        }
        if video {
            // wid embed: set BEFORE initialize — numeric HWND string
            let n_wid = CString::new("wid").unwrap();
            let wid_str: CString = CString::new(hwnd.to_string()).unwrap();
            (a.set_option_string)(h, n_wid.as_ptr(), wid_str.as_ptr());
        }
        // v0.9.0: bundled yt-dlp → native playback of YouTube and 1000+ other
        // sites straight through mpv (hardware-decoded, VLC-grade controls).
        // Format is capped at 1080p and prefers h264 so hardware decode
        // engages on virtually every GPU — no more software-decode CPU burn.
        let ytdlp = crate::ytdlp_path();
        let mut opts: Vec<(&str, String)> = vec![
            // v0.6.2 CRITICAL FIX: idle=yes. mpv's default (idle=no) makes an
            // EMPTY core shut itself down right after initialization — the
            // classic libmpv trap. Audio attaches happened WITHOUT a file, so
            // the core died before the first loadfile ever arrived and every
            // music session was born dead on affected builds.
            ("idle", "yes".into()),
            ("osc", "no".into()),
            ("osd-level", "0".into()),
            ("input-default-bindings", "no".into()),
            ("input-cursor", "no".into()),
            ("cursor-autohide", "no".into()),
            ("keep-open", "no".into()),
            ("sub-auto", "fuzzy".into()),
            ("audio-file-auto", "fuzzy".into()),
            ("terminal", "no".into()),
            ("msg-level", "all=warn".into()),
            // v0.17.0 — ULTRA: DEMUXER CACHE TUNING. mpv's default readahead
            // is a single second of media, so every arrow-key seek re-reads
            // from disk and network streams stall. A 15-second window keeps
            // seeks instant and survives brief hiccups; the caps keep the
            // memory honest (128 MiB forward, 32 MiB back) even on 4K remuxes.
            ("cache", "yes".into()),
            ("demuxer-readahead-secs", "15".into()),
            ("demuxer-max-bytes", "128MiB".into()),
            ("demuxer-max-back-bytes", "32MiB".into()),
        ];
        if let Some(p) = &ytdlp {
            let fwd = p.to_string_lossy().replace('\\', "/");
            opts.push(("ytdl", "yes".into()));
            opts.push(("script-opts", format!("ytdl_hook-ytdl_path={fwd}")));
            opts.push((
                "ytdl-format",
                "bestvideo[height<=?1080][vcodec^=avc1]+bestaudio/bestvideo[height<=?1080]+bestaudio/best[height<=?720]/best".into(),
            ));
        } else {
            opts.push(("ytdl", "no".into()));
        }
        if video {
            // v0.15.2 — SAFE VIDEO. The webview and mpv die on the SAME broken
            // GPU drivers: a machine that needed --disable-gpu just to draw its
            // UI runs D3D11 video output and hardware decode into the very same
            // wall ("nothing plays, it crashes"). Safe mode therefore renders
            // through the D3D11 WARP software rasterizer — "Microsoft Basic
            // Render Driver", built into EVERY Windows install, draws with the
            // CPU and touches zero GPU-driver code — and hardware decode is
            // force-disabled (D3D11VA/NVDEC crash independently of the VO).
            let safe_video = crate::SAFE_VIDEO.load(Ordering::Relaxed);
            if safe_video {
                opts.push(("vo", "gpu,gpu-next".into()));
                opts.push(("d3d11-adapter", "Microsoft Basic Render Driver".into()));
                opts.push(("hwdec", "no".into()));
            } else {
                opts.push(("vo", "gpu-next,gpu".into()));
                // "auto-safe" refuses hwdec on non-whitelisted drivers → silent
                // software decode → CPU burn. "auto" still falls back to SW when
                // genuinely unsupported, but takes the GPU path far more often.
                opts.push(("hwdec", hwdec.as_deref().unwrap_or("auto").into()));
                opts.push(("hwdec-codecs", "all".into()));
            }
            // software-decode fast paths (no-ops when hardware decode engages)
            opts.push(("vd-lavc-fast", "yes".into()));
            opts.push(("vd-lavc-skiploopfilter", "nonref".into()));
        } else {
            // surface-less audio: no video output at all, no album-art window
            opts.push(("vo", "null".into()));
            opts.push(("audio-display", "no".into()));
            opts.push(("force-window", "no".into()));
        }
        for (k, v) in &opts {
            let n = CString::new(*k).unwrap();
            let v = CString::new(v.as_str()).unwrap();
            (a.set_option_string)(h, n.as_ptr(), v.as_ptr());
        }
        let mut code = (a.initialize)(h);
        if code != 0 {
            let why_full = err_str(&a, code);
            crate::bootlog::log(&app, "engine", &format!("mpv_initialize failed with full options: {why_full} — retrying bare-minimum"));
            (a.terminate_destroy)(h);
            // v0.9.0: retry with the BARE minimum option set. A tuned option
            // this particular DLL rejects (removed/renamed options across
            // mpv builds, GPU-adjacent defaults) used to kill the whole
            // engine permanently; the retry isolates option problems from
            // real engine failures and keeps the app playable either way.
            h = (a.create)();
            let mut min_ok = false;
            if !h.is_null() {
                if video {
                    let n_wid = CString::new("wid").unwrap();
                    let wid_str: CString = CString::new(hwnd.to_string()).unwrap();
                    (a.set_option_string)(h, n_wid.as_ptr(), wid_str.as_ptr());
                }
                for (k, v) in [("idle", "yes"), ("terminal", "no"), ("osc", "no")] {
                    let n = CString::new(k).unwrap();
                    let v = CString::new(v).unwrap();
                    (a.set_option_string)(h, n.as_ptr(), v.as_ptr());
                }
                code = (a.initialize)(h);
                min_ok = code == 0;
            }
            if !min_ok {
                let why_min = if h.is_null() {
                    "mpv_create failed on the retry".to_string()
                } else {
                    err_str(&a, code)
                };
                if !h.is_null() {
                    (a.terminate_destroy)(h);
                }
                if hwnd != 0 {
                    DestroyWindow(hwnd);
                }
                st.error = Some(format!(
                    "mpv_initialize failed: {why_full} · minimal-options retry: {why_min}"
                ));
                crate::bootlog::log(&app, "engine", &format!("attach FAILED: {}", st.error.as_deref().unwrap_or("")));
                return st;
            }
        }
        let n = CString::new("time-pos").unwrap();
        (a.observe_property)(h, 1, n.as_ptr(), FMT_DOUBLE);
        let n = CString::new("pause").unwrap();
        (a.observe_property)(h, 2, n.as_ptr(), FMT_FLAG);
        let n = CString::new("duration").unwrap();
        (a.observe_property)(h, 3, n.as_ptr(), FMT_DOUBLE);
        // internet radio now-playing (fires only when the stream provides it)
        let n = CString::new("icy-title").unwrap();
        (a.observe_property)(h, 4, n.as_ptr(), FMT_STRING);

        let stop = Arc::new(AtomicBool::new(false));
        let stop2 = stop.clone();
        let hp = SendPtr(h);
        let thread = std::thread::spawn(move || pump(hp, app2, stop2));

        let mut guard = MPV.lock().unwrap();
        *guard = Some(Instance {
            h: SendPtr(h),
            hwnd,
            shown: false,
            kind: if video { KIND_VIDEO } else { KIND_AUDIO },
            stop,
            joined: Some(thread),
        });
        drop(guard);
        crate::bootlog::log(
            &app,
            "engine",
            &format!("{} engine attached OK", if video { "video" } else { "audio" }),
        );

        // v0.5.0 CPU fix — now that the surface is genuinely attached:
        // strip the DWM material (Mica/Acrylic) while video plays under the
        // transparent webview. Blur-behind over 60fps video was forcing a
        // full-window blur recomposition every single frame. Restored on
        // mpv_detach. Only for VISIBLE (video) attaches — audio sessions
        // keep the glass; there is no video to fight the material.
        if video {
            crate::set_playback_effects(&app, true);
        }
    }
    mpv_status()
}

#[tauri::command]
pub fn mpv_detach(app: AppHandle) -> bool {
    // Phase 3: the engine is GLOBAL. If music is what's loaded, navigating
    // away (Player unmount) must NOT kill it — hide the video surface and
    // keep the engine running. Only video/idle sessions fully release.
    if is_audio_active() {
        if let Some(hwnd) = with_instance(|i, _| i.hwnd) {
            if hwnd != 0 {
                unsafe {
                    ShowWindow(hwnd, SW_HIDE);
                }
            }
        }
        return true;
    }
    // v0.5.0 CPU fix mirror: bring the Mica/Acrylic glass back for the UI
    crate::set_playback_effects(&app, false);
    let released = detach_impl();
    if released {
        // v0.6.2: the JS audio service latches `attached=true` and never saw
        // a "died" event for command-driven teardowns — after watching video
        // (Player unmount → full detach) every later mpv_load hit an empty
        // engine and music stayed broken until restart. Broadcast died so
        // the latch resets; playInner also self-repairs on load failure.
        let _ = app.emit("omp://mpv", serde_json::json!({ "kind": "died" }));
    }
    released
}

/// On-demand engine stats for the "Stats for nerds" overlay.
/// Read only while the overlay is open — zero polling cost when closed.
#[derive(Serialize)]
pub struct EngineStats {
    pub hwdec: String,      // "d3d11va", "nvdec", ... or "no"/"" for software
    pub vo: String,         // active video output driver
    pub vf_fps: f64,        // estimated rendering fps
    pub fps: f64,           // container fps
    pub dropped: u64,       // dropped frame count
    pub audio: String,      // active audio device shorthand
    pub avsync: f64,
    pub bitrate: f64,       // video bitrate kbps
    pub path: String,       // currently loaded media path (ownership checks)
}

#[tauri::command]
pub fn mpv_stats() -> Option<EngineStats> {
    let s = with_instance(|inst, a| unsafe {
        let h = inst.h.0;
        let prop = |name: &str| -> String {
            get_prop_string(a, h, name).unwrap_or_default()
        };
        EngineStats {
            hwdec: prop("hwdec-current"),
            vo: prop("current-vo"),
            vf_fps: prop("estimated-vf-fps").parse().unwrap_or(0.0),
            fps: prop("container-fps").parse().unwrap_or(0.0),
            dropped: prop("dropped-frame-count").parse().unwrap_or(0),
            audio: prop("current-ao"),
            avsync: prop("avsync").parse().unwrap_or(0.0),
            bitrate: prop("video-bitrate").parse().unwrap_or(0.0),
            path: prop("path"),
        }
    });
    s
}

/// v0.6.1 — engine diagnostics for the Settings screen. When libmpv fails to
/// load on a user machine (blocked DLL, missing Vulkan loader, AV quarantine)
/// every symptom used to be silent: no music, no thumbnails, a vague warning.
/// This reports the EXACT probe result: which path exists, which loaded, and
/// the raw Win32 error code of the failure.
#[derive(Serialize)]
pub struct EngineDiag {
    pub available: bool,     // DLL loaded + symbols resolved (cached decision)
    pub initialized: bool,   // an mpv instance exists right now
    pub dll_path: String,    // the path that LOADED ("" when none)
    pub probed_path: String, // the candidate we tried last in this call
    pub load_error: u32,     // GetLastError of the failed LoadLibraryW (0 = ok)
    pub version: Option<String>,
    /// v0.9.0 — one line per loader candidate: accepted / rejected / refused.
    /// Turns the old one-bit verdict into a readable trail ("DLL found but
    /// did not initialise" now says WHICH file was loaded and WHY it failed).
    pub attempts: Vec<String>,
}

#[tauri::command]
pub fn mpv_diag() -> EngineDiag {
    #[cfg(windows)]
    unsafe {
        // v0.9.0: run the SAME defensive loader the app uses and surface its
        // full attempt trail. A successful fresh load also self-heals the
        // cached API (covers "environment repaired after boot" without a
        // manual Re-test).
        let rep = load_api_logged();
        if rep.api.is_some() {
            if let Ok(mut g) = API.lock() {
                if g.is_none() {
                    *g = rep.api.map(Arc::new);
                }
            }
        }
        let a = api();
        EngineDiag {
            available: a.is_some(),
            initialized: MPV.lock().map(|g| g.is_some()).unwrap_or(false),
            dll_path: rep.dll_path,
            probed_path: rep.attempts.last().cloned().unwrap_or_default(),
            load_error: if a.is_some() { 0 } else { rep.last_error },
            version: a.map(|a| api_version_string((a.client_api_version)())),
            attempts: rep.attempts,
        }
    }
    #[cfg(not(windows))]
    {
        EngineDiag {
            available: api().is_some(),
            initialized: false,
            dll_path: String::new(),
            probed_path: String::new(),
            load_error: 0,
            version: None,
            attempts: Vec::new(),
        }
    }
}

/// True when the engine has an AUDIO file loaded —
/// drives "close keeps the music playing" background behaviour.
/// Embedded album art counts as audio; any real video track counts as video.
pub(crate) fn is_audio_active() -> bool {
    with_instance(|inst, a| unsafe {
        // idle-active: nothing queued at all
        let idle = get_prop_string(a, inst.h.0, "idle-active")
            .map(|s| s == "yes" || s == "true")
            .unwrap_or(true);
        if idle {
            return false;
        }
        let tracks = get_prop_string(a, inst.h.0, "track-list").unwrap_or_default();
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&tracks) else {
            return false;
        };
        let Some(arr) = v.as_array() else { return false };
        // any real (non-albumart) video track → this is video, not audio
        !arr.iter().any(|t| {
            t.get("type").and_then(|x| x.as_str()) == Some("video")
                && t.get("albumart").and_then(|x| x.as_bool()) != Some(true)
        })
    })
    .unwrap_or(false)
}

fn detach_impl() -> bool {
    let taken = MPV.lock().ok().and_then(|mut g| g.take());
    if let Some(inst) = taken {
        inst.stop.store(true, Ordering::Relaxed);
        if let Some(a) = api() {
            unsafe { (a.wakeup)(inst.h.0) };
            if let Some(j) = inst.joined {
                let _ = j.join();
            }
            unsafe { (a.terminate_destroy)(inst.h.0) };
        }
        if inst.hwnd != 0 {
            unsafe {
                DestroyWindow(inst.hwnd);
            }
        }
        true
    } else {
        false
    }
}

/// App exit: release everything.
pub fn shutdown_all() {
    detach_impl();
}

#[tauri::command]
pub fn mpv_set_rect(app: AppHandle, x: f64, y: f64, w: f64, h: f64) -> bool {
    let Some(main) = app.get_webview_window("main") else { return false };
    let Ok(scale) = main.scale_factor() else { return false };
    let px = (x * scale).round() as i32;
    let py = (y * scale).round() as i32;
    let pw = ((w * scale).round() as i32).max(1);
    let ph = ((h * scale).round() as i32).max(1);
    with_instance(|inst, _| {
        // surface-less audio instance — nothing to position
        if inst.hwnd == 0 {
            return false;
        }
        unsafe {
            SetWindowPos(inst.hwnd, 0, px, py, pw, ph, SWP_NOZORDER | SWP_NOACTIVATE);
            if !inst.shown {
                ShowWindow(inst.hwnd, SW_SHOW);
                if let Some(mut g) = MPV.lock().ok() {
                    if let Some(i) = g.as_mut() {
                        i.shown = true;
                    }
                }
            }
        }
        true
    })
    .unwrap_or(false)
}

#[tauri::command]
pub fn mpv_load(source: String, start: Option<f64>) -> bool {
    // v0.9.0: without the bundled extractor a YouTube URL would be fed to
    // the demuxer as raw HTML — a pointless spin and a wall of junk errors.
    // Refuse it cleanly; the UI routes YouTube links to the embed path when
    // native playback isn't available.
    if crate::is_youtube_url(&source) && crate::ytdlp_path().is_none() {
        return false;
    }
    let path = resolve_media(&source);
    with_instance(|inst, a| unsafe {
        if let Some(s) = start {
            if s > 0.5 {
                set_prop_string(a, inst.h.0, "start", &format!("{s:.3}"));
            }
        }
        let r = command(a, inst.h.0, &["loadfile", &path, "replace"]);
        // clear so the next load starts from 0
        set_prop_string(a, inst.h.0, "start", "none");
        r.is_ok()
    })
    .unwrap_or(false)
}

#[tauri::command]
pub fn mpv_stop() -> bool {
    with_instance(|inst, a| unsafe { command(a, inst.h.0, &["stop"]).is_ok() }).unwrap_or(false)
}

#[tauri::command]
pub fn mpv_toggle_pause() -> bool {
    with_instance(|inst, a| unsafe { command(a, inst.h.0, &["cycle", "pause"]).is_ok() }).unwrap_or(false)
}

#[tauri::command]
pub fn mpv_set_paused(v: bool) -> bool {
    with_instance(|inst, a| unsafe {
        set_prop_string(a, inst.h.0, "pause", if v { "yes" } else { "no" })
    })
    .unwrap_or(false)
}

#[tauri::command]
pub fn mpv_seek(t: f64, rel: Option<bool>) -> bool {
    let mode = if rel.unwrap_or(false) { "relative" } else { "absolute" };
    with_instance(|inst, a| unsafe {
        command(a, inst.h.0, &["seek", &format!("{t:.3}"), mode, "exact"]).is_ok()
    })
    .unwrap_or(false)
}

#[tauri::command]
pub fn mpv_set_speed(v: f64) -> bool {
    with_instance(|inst, a| unsafe { set_prop_string(a, inst.h.0, "speed", &format!("{v:.3}")) })
        .unwrap_or(false)
}

#[tauri::command]
pub fn mpv_set_volume(v: f64) -> bool {
    with_instance(|inst, a| unsafe {
        set_prop_string(a, inst.h.0, "mute", "no")
            && set_prop_string(a, inst.h.0, "volume", &format!("{v:.1}"))
    })
    .unwrap_or(false)
}

#[tauri::command]
pub fn mpv_set_muted(v: bool) -> bool {
    with_instance(|inst, a| unsafe {
        set_prop_string(a, inst.h.0, "mute", if v { "yes" } else { "no" })
    })
    .unwrap_or(false)
}

/// Video adjustments — GPU shader eq, ~zero CPU (vs. CSS filters).
#[tauri::command]
pub fn mpv_set_eq(b: i32, c: i32, s: i32, h: i32) -> bool {
    with_instance(|inst, a| unsafe {
        set_prop_string(a, inst.h.0, "brightness", &b.to_string())
            & set_prop_string(a, inst.h.0, "contrast", &c.to_string())
            & set_prop_string(a, inst.h.0, "saturation", &s.to_string())
            & set_prop_string(a, inst.h.0, "hue", &h.to_string())
    })
    .unwrap_or(false)
}

/// Audio EQ presets — ffmpeg `af` chains (bass/treble biquads, peak filters).
/// Applied to the live engine instantly; empty string resets to flat. When no
/// engine instance exists the property set fails harmlessly (returns false).
#[tauri::command]
pub fn mpv_set_af(preset: String) -> bool {
    let af = match preset.as_str() {
        "bass" => "bass=g=6:f=105:w=0.7",
        "vocal" => "equalizer=f=900:t=q:w=1.6:g=3,equalizer=f=2800:t=q:w=1.8:g=2.5",
        "treble" => "treble=g=5:f=9000:w=0.6",
        "rock" => "bass=g=4:f=120:w=0.8,treble=g=3:f=6500:w=0.6",
        // v0.17.0 — NIGHT: EBU R128 loudness normalization. Quiet-night mode:
        // whispers stay audible, explosions stop waking the house. One-pass
        // loudnorm at a conservative target — no dynamic-range destruction.
        "night" => "loudnorm=I=-18:TP=-1.5:LRA=9",
        _ => "", // "off" → flat (clears the chain)
    };
    with_instance(|inst, a| unsafe {
        set_prop_string(a, inst.h.0, "af", af)
            & set_prop_string(a, inst.h.0, "af-defaults", "")
    })
    .unwrap_or(false)
}

#[tauri::command]
pub fn mpv_set_transform(aspect: String, zoom: f64, rotate: i32) -> bool {
    with_instance(|inst, a| unsafe {
        // UI aspect ids → mpv: fit=letterbox, fill=panscan crop, stretch=ignore AR
        let _ = match aspect.as_str() {
            "fill" => {
                set_prop_string(a, inst.h.0, "video-aspect-override", "no")
                    && set_prop_string(a, inst.h.0, "panscan", "1.0")
                    && set_prop_string(a, inst.h.0, "keepaspect", "yes")
            }
            "stretch" => {
                set_prop_string(a, inst.h.0, "panscan", "0.0")
                    && set_prop_string(a, inst.h.0, "keepaspect", "no")
            }
            "16:9" | "4:3" => {
                set_prop_string(a, inst.h.0, "panscan", "0.0")
                    && set_prop_string(a, inst.h.0, "keepaspect", "yes")
                    && set_prop_string(a, inst.h.0, "video-aspect-override", &aspect)
            }
            _ => {
                set_prop_string(a, inst.h.0, "panscan", "0.0")
                    && set_prop_string(a, inst.h.0, "keepaspect", "yes")
                    && set_prop_string(a, inst.h.0, "video-aspect-override", "no")
            }
        };
        // zoom is linear 1..2.5 → mpv video-zoom is log2 scale
        let z = (zoom.max(1.0)).log2();
        set_prop_string(a, inst.h.0, "video-zoom", &format!("{z:.4}"))
            && set_prop_string(a, inst.h.0, "video-rotate", &rotate.to_string())
    })
    .unwrap_or(false)
}

#[tauri::command]
pub fn mpv_set_ab(a: Option<f64>, b: Option<f64>) -> bool {
    with_instance(|inst, api| unsafe {
        let sa = a.map(|v| format!("{v:.3}")).unwrap_or_else(|| "no".into());
        let sb = b.map(|v| format!("{v:.3}")).unwrap_or_else(|| "no".into());
        set_prop_string(api, inst.h.0, "ab-loop-a", &sa)
            && set_prop_string(api, inst.h.0, "ab-loop-b", &sb)
    })
    .unwrap_or(false)
}

#[tauri::command]
pub fn mpv_set_delays(sub: f64, audio: f64) -> bool {
    with_instance(|inst, a| unsafe {
        set_prop_string(a, inst.h.0, "sub-delay", &format!("{sub:.2}"))
            && set_prop_string(a, inst.h.0, "audio-delay", &format!("{audio:.2}"))
    })
    .unwrap_or(false)
}

#[tauri::command]
pub fn mpv_sub_visibility(v: bool) -> bool {
    with_instance(|inst, a| unsafe {
        set_prop_string(a, inst.h.0, "sub-visibility", if v { "yes" } else { "no" })
    })
    .unwrap_or(false)
}

#[tauri::command]
pub fn mpv_sub_add(path: String) -> bool {
    with_instance(|inst, a| unsafe {
        command(a, inst.h.0, &["sub-add", &path, "select"]).is_ok()
    })
    .unwrap_or(false)
}

#[tauri::command]
pub fn mpv_set_track(kind: String, id: i64) -> bool {
    with_instance(|inst, a| unsafe { set_prop_string(a, inst.h.0, &kind, &id.to_string()) })
        .unwrap_or(false)
}

#[tauri::command]
pub fn mpv_snapshot() -> Option<String> {
    let base = std::env::var("USERPROFILE").unwrap_or_else(|_| ".".into());
    let dir = Path::new(&base).join("Pictures").join("OMP");
    let _ = std::fs::create_dir_all(&dir);
    let stamp = (std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as u64)
        % 100_000_000;
    let file = dir.join(format!("OMP-snapshot-{stamp}.png"));
    let target = file.to_string_lossy().into_owned();
    with_instance(|inst, a| unsafe {
        command(a, inst.h.0, &["screenshot-to-file", &target, "subtitles"]).is_ok()
    })?;
    Some(target)
}

// v0.17.0 — ULTRA: CHAPTERS. MKV/MP4 embedded chapter lists surface to the
// Player: menu, PageUp/PageDown navigation, ticks on the seek bar.
// mpv_get_property_string renders node-typed properties (chapter-list is an
// array of {title, time}) as JSON — parse and ship it. `chapter` is the
// 0-based current index (or "-1" when none/no file).
#[derive(Serialize)]
pub struct ChapterInfo {
    pub title: String,
    pub time: f64,
}

#[derive(Serialize)]
pub struct ChaptersState {
    pub chapters: Vec<ChapterInfo>,
    pub current: i64,
}

#[tauri::command]
pub fn mpv_chapters() -> Option<ChaptersState> {
    with_instance(|inst, a| unsafe {
        let h = inst.h.0;
        let list_json = get_prop_string(a, h, "chapter-list").unwrap_or_default();
        let current = get_prop_string(a, h, "chapter")
            .unwrap_or_default()
            .parse()
            .unwrap_or(-1);
        let mut chapters: Vec<ChapterInfo> = Vec::new();
        if !list_json.is_empty() {
            if let Ok(arr) = serde_json::from_str::<Vec<serde_json::Value>>(&list_json) {
                for c in arr {
                    let title = c
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let time = c.get("time").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    chapters.push(ChapterInfo { title, time });
                }
            }
        }
        ChaptersState { chapters, current }
    })
}

#[tauri::command]
pub fn mpv_set_chapter(idx: i64) -> bool {
    with_instance(|inst, a| unsafe {
        set_prop_string(a, inst.h.0, "chapter", &idx.to_string())
    })
    .unwrap_or(false)
}

/* ------------------------------------------------------------------ */
/* Headless metadata probe (Phase 2 library)                           */
/*                                                                     */
/* Uses a THROWAWAY libmpv instance with vo=image / ao=null:           */
/*   * demux open  → FILE_LOADED   → duration, tracks, video-params    */
/*   * 1 decoded frame at ~25% → vo=image writes the thumbnail         */
/* No window, no audio, no network. Zero impact on live playback —     */
/* this runs on the library scanner thread, not the playback engine.   */
/* ------------------------------------------------------------------ */

pub(crate) struct ProbeMeta {
    pub duration: f64,
    pub width: i64,
    pub height: i64,
    pub video_codec: String,
    pub audio_codec: String,
    pub container: String,
    /// embedded tag metadata (Phase 3 audio library)
    pub artist: String,
    pub album: String,
    pub genre: String,
    /// true when a thumbnail image was written into `thumb_dir`
    pub thumb: bool,
}

#[cfg(windows)]
pub(crate) fn probe_media(path: &str, thumb_dir: Option<&Path>, audio: bool) -> Option<ProbeMeta> {
    let a = api()?;
    let a = a.as_ref(); // &MpvApi — Arc binding stays alive to the end of scope
    let want_thumb = thumb_dir.is_some();
    if want_thumb {
        let _ = std::fs::create_dir_all(thumb_dir.unwrap());
    }
    let h = unsafe { (a.create)() };
    if h.is_null() {
        return None;
    }
    let mut out = None;
    unsafe {
        let mut opts: Vec<(&str, String)> = vec![
            ("vo", if want_thumb { "image" } else { "null" }.into()),
            ("ao", "null".into()),
            ("frames", "1".into()),
            // audio: embedded album art is the first frame — seek must stay at 0
            ("start", if audio { "0".into() } else { "+25%".into() }),
            ("hwdec", "no".into()),
            ("pause", "no".into()),
            ("terminal", "no".into()),
            ("msg-level", "all=error".into()),
            ("keep-open", "no".into()),
            ("osc", "no".into()),
            ("input-default-bindings", "no".into()),
            ("input-vo-keyboard", "no".into()),
            ("ytdl", "no".into()),
        ];
        if let Some(dir) = thumb_dir {
            opts.push(("vo-image-outdir", dir.to_string_lossy().into_owned()));
            opts.push(("vo-image-format", "jpg".into()));
            opts.push(("vo-image-quality", "86".into()));
        }
        let mut ok = true;
        for (k, v) in &opts {
            let cs = CString::new(*k).unwrap();
            let vs = CString::new(v.as_str()).unwrap();
            if (a.set_option_string)(h, cs.as_ptr(), vs.as_ptr()) != 0 {
                // vo=image unsupported on this build → degrade to vo=null but keep probing
                if *k == "vo" {
                    let cs2 = CString::new("vo").unwrap();
                    let vs2 = CString::new("null").unwrap();
                    let _ = (a.set_option_string)(h, cs2.as_ptr(), vs2.as_ptr());
                }
                if *k == "ao" {
                    ok = false;
                }
            }
        }
        if ok && (a.initialize)(h) == 0 {
            let path_c = CString::new(path).ok()?;
            let cmd = CString::new("loadfile").unwrap();
            let rep = CString::new("replace").unwrap();
            let args = [cmd.as_ptr(), path_c.as_ptr(), rep.as_ptr(), std::ptr::null()];
            let _ = (a.command)(h, args.as_ptr());

            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(25);
            let mut duration = 0f64;
            let mut width = 0i64;
            let mut height = 0i64;
            let mut vcodec = String::new();
            let mut acodec = String::new();
            let mut container = String::new();
            let mut artist = String::new();
            let mut album = String::new();
            let mut genre = String::new();
            loop {
                if std::time::Instant::now() > deadline {
                    break;
                }
                let ev = (a.wait_event)(h, 0.25);
                if ev.is_null() {
                    continue;
                }
                match (*ev).event_id {
                    EV_FILE_LOADED => {
                        duration = get_prop_string(a, h, "duration")
                            .and_then(|s| s.parse::<f64>().ok())
                            .unwrap_or(0.0);
                        if let Ok(v) = get_prop_string(a, h, "video-params")
                            .unwrap_or_default()
                            .parse::<serde_json::Value>()
                        {
                            width = v.get("w").and_then(|x| x.as_i64()).unwrap_or(0);
                            height = v.get("h").and_then(|x| x.as_i64()).unwrap_or(0);
                        }
                        if let Ok(tracks) = serde_json::from_str::<serde_json::Value>(
                            &get_prop_string(a, h, "track-list").unwrap_or_default(),
                        ) {
                            if let Some(arr) = tracks.as_array() {
                                for t in arr {
                                    let ty = t.get("type").and_then(|x| x.as_str()).unwrap_or("");
                                    let codec =
                                        t.get("codec").and_then(|x| x.as_str()).unwrap_or("");
                                    if ty == "video" && vcodec.is_empty() && codec != "mjpeg" && codec != "png" {
                                        vcodec = codec.to_string();
                                    }
                                    if ty == "audio" && acodec.is_empty() {
                                        acodec = codec.to_string();
                                    }
                                }
                            }
                        }
                        container = get_prop_string(a, h, "file-format").unwrap_or_default();
                        // Phase 3: tag metadata (ID3/FLAC/Vorbis). ffmpeg demuxers
                        // hand tags over lowercase; try common casings as fallback.
                        artist = tag_lookup(a, h, &["artist", "Artist", "ARTIST", "album_artist", "albumartist"]);
                        album = tag_lookup(a, h, &["album", "Album", "ALBUM"]);
                        genre = tag_lookup(a, h, &["genre", "Genre", "GENRE"]);
                    }
                    EV_END_FILE | EV_SHUTDOWN => break,
                    _ => {}
                }
            }
            let mut thumb = false;
            if want_thumb {
                if let Some(dir) = thumb_dir {
                    // vo=image writes exactly one jpg for our frames=1 run
                    if let Ok(entries) = std::fs::read_dir(dir) {
                        for e in entries.flatten() {
                            let p = e.path();
                            if p.extension().and_then(|x| x.to_str()) == Some("jpg") {
                                thumb = true;
                                break;
                            }
                        }
                    }
                }
            }
            out = Some(ProbeMeta {
                duration,
                width,
                height,
                video_codec: vcodec,
                audio_codec: acodec,
                container,
                artist,
                album,
                genre,
                thumb,
            });
        }
        (a.terminate_destroy)(h);
    }
    out
}

/// Read a tag via metadata/by-key with case fallbacks. Empty when absent.
#[cfg(windows)]
unsafe fn tag_lookup(a: &MpvApi, h: *mut MpvHandle, keys: &[&str]) -> String {
    for k in keys {
        let prop = format!("metadata/by-key/{k}");
        if let Some(v) = get_prop_string(a, h, &prop) {
            let v = v.trim().to_string();
            if !v.is_empty() {
                return v;
            }
        }
    }
    String::new()
}

#[cfg(not(windows))]
pub(crate) fn probe_media(_path: &str, _thumb_dir: Option<&Path>, _audio: bool) -> Option<ProbeMeta> {
    None
}
