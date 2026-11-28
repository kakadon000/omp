//! v0.15.10 — THE CONTROL MOUSE.
//!
//! Thirty-plus releases chased a blank window that turned out to hit EVERY
//! machine ("kisi ke pc ma be ni chal raha"). The disease also reproduces on
//! the CI runner class — which turns the runner into a laboratory: whatever
//! fails there can be dissected there, without any user in the loop.
//!
//! This binary is the control specimen: the SAME WebView2 engine this whole
//! saga is about, with NONE of OMP's settings — no transparent window, no
//! hidden-until-handshake, no ladder, no engine-flag environment variable,
//! no splashscreen, no custom user-data folder, no initialization scripts.
//! A plain visible tao window at a plain size, a webview built straight
//! into it loading a high-contrast HTML string (red field, yellow MINWRY
//! OK headline — impossible to confuse with a constant dead fill).
//!
//! What its verdict means on a machine where OMP measures flat:
//!   minwry VISIBLE  → the engine presents fine here; the poison is one of
//!                     OMP's construction choices → bisect them one launch
//!                     at a time (the first lever ships this round: a main
//!                     window created VISIBLE at creation instead of hidden).
//!   minwry FLAT too → WebView2 presentation is dead for EVERY app on this
//!                     machine; window pixels carry no signal at all and
//!                     the hunt moves fully to the CDP page-raster witness.
//!
//! Built into target/release/ alongside OMP.exe; the smoke gate runs it as
//! launch L10 before every OMP pixel verdict is interpreted.

fn main() {
    #[cfg(windows)]
    run();
    #[cfg(not(windows))]
    eprintln!("minwry is the Windows control specimen — nothing to do here");
}

#[cfg(windows)]
fn run() {
    use tao::event_loop::{ControlFlow, EventLoop};
    use tao::window::WindowBuilder;
    use wry::WebViewBuilder;

    println!("minwry: the control specimen — bare tao window + bare WebView2, zero OMP options");
    let event_loop = EventLoop::new();
    let window = WindowBuilder::new()
        .with_title("MINWRY CONTROL — bare wry + WebView2")
        .with_inner_size(tao::dpi::LogicalSize::new(900.0, 620.0))
        .build(&event_loop)
        .expect("minwry: window failed to build");
    println!(
        "minwry: window up, visible={} {}x{}",
        window.is_visible(),
        window.inner_size().width,
        window.inner_size().height,
    );

    let html = "<!doctype html><html><body style=\"margin:0;background:#dd2222;\
        display:flex;align-items:center;justify-content:center\">\
        <h1 style=\"color:#ffe100;font-size:72px;font-family:sans-serif\">MINWRY OK</h1>\
        </body></html>";
    let _webview = WebViewBuilder::new()
        .with_html(html)
        .build(&window)
        .expect("minwry: webview failed to build");
    println!("minwry: webview built into the visible window — entering the loop");

    // `run` diverges (never returns).
    event_loop.run(move |_, _, control_flow| {
        *control_flow = ControlFlow::Wait;
    });
}
