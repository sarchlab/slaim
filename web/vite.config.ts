import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import project from "../package.json" with { type: "json" };
import { buildOf } from "./build.ts";

// `npm run dev:web` serves the site with hot reload and passes API calls to a
// head running on the default port.
const head = "http://127.0.0.1:8420";

export default defineConfig({
  plugins: [react()],
  define: { __BUILD__: JSON.stringify(buildOf(fileURLToPath(new URL("..", import.meta.url)), project.version)) },
  server: { proxy: { "/api": head, "/llms.txt": head, "/task-sources.md": head, "/join.sh": head } },
});
