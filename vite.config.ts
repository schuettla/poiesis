import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// @tauri-apps/cli sets TAURI_DEV_HOST when running `tauri dev` on a device/host.
const host = process.env.TAURI_DEV_HOST;

// https://vitejs.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],

  // Tauri expects a fixed port and fails if it is not available.
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // Don't watch the Rust backend; it has its own watcher via `tauri dev`.
      ignored: ["**/src-tauri/**"],
    },
  },

  // `EDT-1`: Monaco's worker. ES format, so Vite emits `new Worker(url, {type:
  // "module"})` against a same-origin chunk. The default IIFE format can route
  // a worker through a `Blob` URL, which the app's CSP (`script-src 'self'`,
  // no `blob:`) blocks outright — the editor would then silently lose word
  // suggestions and link detection with only a console error to show for it.
  worker: {
    format: "es",
  },

  // Produce a build that Tauri can package.
  build: {
    target: "chrome105",
    minify: !process.env.TAURI_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_DEBUG,
    // The main window, and the voice control bar (`VC-1`).
    rollupOptions: { input: { main: "index.html", voicebar: "voicebar.html", voicepoint: "voicepoint.html" } },
  },

  // Unit tests over lib/ logic default to `node` — the frontend is designed to
  // import cleanly outside the desktop app (see `inTauri()`). The render smoke
  // test opts into jsdom per-file with a `@vitest-environment` docblock.
  test: {
    environment: "node",
    setupFiles: ["./src/testSetup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
  },
}));
