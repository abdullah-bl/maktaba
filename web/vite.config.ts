import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The onebase backend (the mock on 8797 while the UI is built, the real server on 8791
// later) owns /api/* and Maktaba's own MCP endpoint at /mcp (docs/CONTRACT.md §0).
const BACKEND = process.env.MAKTABA_BACKEND ?? "http://127.0.0.1:8797";

const proxy = {
  "/api": { target: BACKEND, changeOrigin: true, ws: true },
  "/_onebase": { target: BACKEND, changeOrigin: true },
  // MCP (no auth): the Agents page lists its tools; an agent can be pointed here too
  "/mcp": { target: BACKEND, changeOrigin: true },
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
