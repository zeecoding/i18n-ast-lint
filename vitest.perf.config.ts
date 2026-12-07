import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@locale-lint/core": resolve(__dirname, "packages/core/src/index.ts"),
    },
  },
  test: {
    include: ["packages/**/tests/benchmarks/**/*.test.ts"],
    fileParallelism: false,
    globals: false,
    environment: "node",
  },
});
