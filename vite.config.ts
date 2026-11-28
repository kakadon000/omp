import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "path";

// base "./" keeps the build relocatable: works in Tauri (tauri://) and on
// GitHub Pages under /app/ without extra config.
export default defineConfig({
  base: "./",
  plugins: [react()],
  css: { postcss: {} }, // don't inherit stray parent-directory PostCSS configs
  build: {
    outDir: "dist",
    assetsDir: "assets",
    // v0.17.0 — ULTRA: WebView2 is an evergreen Chromium; shipping ES2021
    // output forced extra transforms and helpers on every boot. ES2022 is
    // natively supported by every WebView2 we target (and the dashboard
    // fallback webview), so the payload shrinks and parses faster.
    target: "es2022",
    // v0.17.0 — vendor split: the React stack lands in its own chunk so the
    // app shell (boot hero → interactive) parses without re-reading vendor
    // bytes, and future releases reuse the unchanged vendor chunk.
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        splash: resolve(__dirname, "splash.html"),
        widget: resolve(__dirname, "widget.html"),
      },
      output: {
        manualChunks: {
          react: ["react", "react-dom", "scheduler"],
          tauri: ["@tauri-apps/api"],
        },
      },
    },
    chunkSizeWarningLimit: 900,
  },
});
