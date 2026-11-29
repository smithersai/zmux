import vibelang from "vibelang-vite"
import { configDefaults, defineConfig } from "vitest/config"

export default defineConfig({
  plugins: [vibelang({ project: "tsconfig.test.json" })],
  test: {
    environment: "node",
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: [...configDefaults.include, "test/**/*.test.vibe"]
  }
})
