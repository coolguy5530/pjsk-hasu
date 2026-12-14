import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

const ROOT = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig(({ mode }) => {
  const fileEnv = loadEnv(mode, ROOT, "");
  return {
    // /pjsk-hasu/ on GitHub Pages (the workflow sets VITE_BASE_PATH)
    base: process.env.VITE_BASE_PATH || fileEnv.VITE_BASE_PATH || "/",
    // the vendored remoteAssets.ts appends it to public/data URLs so a deploy busts their cache
    define: { __BUILD_ID__: JSON.stringify(Date.now().toString(36)) },
    plugins: [react()],
    build: { assetsDir: "static" },
    // agents' git worktrees live under .claude/worktrees: their edits mustn't reload this checkout's page
    server: { port: 5174, host: true, watch: { ignored: ["**/.claude/**"] } },
  };
});
