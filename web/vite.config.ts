import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5173, strictPort: true, proxy: { "/api": { target: process.env.QUICK_TRANSFER_BACKEND ?? "http://127.0.0.1:8787", ws: true }, "/health": process.env.QUICK_TRANSFER_BACKEND ?? "http://127.0.0.1:8787" } },
  build: { outDir: "dist", emptyOutDir: true },
});
