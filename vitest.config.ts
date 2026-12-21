import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        // The web app's "@/..." imports (apps/web/tsconfig.json paths), so page components can be rendered in tests.
        resolve: { alias: { "@": fileURLToPath(new URL("./apps/web", import.meta.url)) } },
        test: {
          name: "unit",
          include: [
            "packages/*/test/**/*.test.ts",
            "apps/web/test/**/*.test.{ts,tsx}",
            "apps/desktop/test/**/*.test.ts",
            "apps/desk-host/test/**/*.test.ts",
          ],
          environment: "node",
        },
      },
      {
        test: {
          name: "integration",
          include: ["tests/integration/*.test.ts"],
          exclude: ["tests/integration/**/*.live.test.ts", "**/node_modules/**"],
          environment: "node",
          globalSetup: ["tests/integration/global-setup.ts"],
          testTimeout: 60_000,
          hookTimeout: 180_000,
          fileParallelism: false,
        },
      },
      {
        test: {
          name: "live",
          include: ["tests/integration/*.live.test.ts"],
          environment: "node",
          testTimeout: 60_000,
        },
      },
    ],
  },
});
