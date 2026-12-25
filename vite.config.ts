import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig(async () => ({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    target: process.env.TAURI_ENV_PLATFORM == "windows" ? "chrome105" : "safari13",
    minify: !process.env.TAURI_ENV_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
  },
  test: {
    environment: "jsdom",
    // Stylesheets import as empty by default; the contrast test reads them.
    css: { include: [/globals\.css/, /tailwindcss/, /sonner.dist.styles\.css/] },
    globals: true,
    setupFiles: [path.resolve(__dirname, "./src/test/setup.ts")],
    // Only discover tests in the real source tree. Nested git worktrees can
    // contain stale copies of these test files and must not be discovered.
    // e2e/ belongs to Playwright, workers/ to each Worker's own Vitest.
    exclude: ["**/node_modules/**", "**/dist/**", "**/worktrees/**", "**/e2e/**", "**/workers/**"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/test/**", "src/**/*.test.*"],
    },
  },
}));
