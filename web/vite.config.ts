/**
 * Vite config: React plugin, and a dev proxy so the board talks to the API on :4317
 * without CORS (the production build is served by the API server itself).
 */
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": { target: "http://127.0.0.1:4317", changeOrigin: false },
      "/hooks": { target: "http://127.0.0.1:4317", changeOrigin: false },
    },
  },
});
