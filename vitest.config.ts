import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // 3g: el default de 5 s es frágil (PGlite + modelo real en cargas
    // paralelas). Hooks con margen para la primera descarga del modelo.
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});