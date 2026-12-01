import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "src/**/*.test.ts", "worker/**/*.test.ts"],
    testTimeout: 15_000,
  },
});
