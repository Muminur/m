import { defineConfig } from "vitest/config";

// The Worker's own config: without one, Vitest would find the app's
// vite.config.ts further up.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
