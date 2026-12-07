import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@locale-lint/core": resolve(__dirname, "packages/core/src/index.ts"),
    },
  },
  test: {
    include: ["packages/**/tests/**/*.test.ts"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "packages/**/tests/benchmarks/**/*.test.ts",
    ],
    benchmark: {
      include: ["packages/**/tests/**/*.bench.ts"],
    },
    poolOptions: {
      threads: {
        minThreads: 1,
        maxThreads: 4,
      },
      forks: {
        minForks: 1,
        maxForks: 4,
      },
    },
    globals: false,
    environment: "node",
  },
});
