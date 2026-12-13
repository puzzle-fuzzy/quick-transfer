import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
let commit = 'unknown';
try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
catch { /* 源码归档不一定含 Git 元数据，诊断如实显示 unknown。 */ }

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react()],
  define: { __QUICK_TRANSFER_VERSION__: JSON.stringify(version), __QUICK_TRANSFER_COMMIT__: JSON.stringify(commit) },
  server: { host: "127.0.0.1", port: 5173, strictPort: true, proxy: { "/api": { target: process.env.QUICK_TRANSFER_BACKEND ?? "http://127.0.0.1:8787", ws: true }, "/health": process.env.QUICK_TRANSFER_BACKEND ?? "http://127.0.0.1:8787" } },
  build: { outDir: "dist", emptyOutDir: true },
});
