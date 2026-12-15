import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The onebase backend (the mock on 8797 during the foundation wave, the real
// server later) owns /api/* and serves the browser client under /_onebase/*.
const BACKEND = process.env.MAKTABA_BACKEND ?? "http://127.0.0.1:8797";

const proxy = {
  "/api": { target: BACKEND, changeOrigin: true, ws: true },
  "/_onebase": { target: BACKEND, changeOrigin: true },
  // MCP and its OAuth discovery, so an agent can be pointed at the dev server too
  "/mcp": { target: BACKEND, changeOrigin: true },
  "/.well-known": { target: BACKEND, changeOrigin: true },
};

export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5173, strictPort: true, proxy },
  preview: { host: "127.0.0.1", port: 4173, strictPort: true, proxy },
  build: {
    outDir: "../public",
    emptyOutDir: true,
    target: "es2022",
    assetsInlineLimit: 0,
  },
});
