import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

export default defineConfig({
  root: "web",
  plugins: [react()],
  worker: { format: "es" },
  build: { outDir: "dist", emptyOutDir: true, target: "es2022", assetsInlineLimit: 0 },
  server: { fs: { allow: [fileURLToPath(new URL(".", import.meta.url))] }, proxy: process.env["API"] ? { "/api": process.env["API"] } : {} },
  test: { root: fileURLToPath(new URL(".", import.meta.url)), include: ["tests/**/*.test.ts"] },
});
