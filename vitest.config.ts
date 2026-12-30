import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      // `testTimeout`: tests run shell scripts, and wait for the monitor's rest, 9 times as long as a pass took: seconds on a slow machine.
      { test: { name: "server", include: ["test/*.test.ts"], testTimeout: 30_000 } },
      {
        plugins: [react()],
        define: { __BUILD__: JSON.stringify({ label: "v1.2.3", href: "https://github.com/sarchlab/slaim/releases/tag/v1.2.3" }) },
        // `css`: the theme test reads the stylesheet to check the colors it assigns.
        test: { name: "web", include: ["web/src/**/*.test.{ts,tsx}"], environment: "jsdom", setupFiles: ["web/src/test/setup.ts"], css: true },
      },
    ],
  },
});
