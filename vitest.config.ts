import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Fase 3: con template PGlite + provider de modelo singleton, el test
    // más lento medida es ~8 s (CLI subprocess con tsx). 20 s da margen
    // de sobra y hace fallar rápido un test colgado (antes: 30 s).
    testTimeout: 20_000,
    // Los hooks ya no esperan la descarga del modelo (h2 tiene su propio
    // override de 600 s en el test de primera corrida); 60 s alcanza para
    // construir el template PGlite en la peor carga.
    hookTimeout: 60_000,
    // 26 archivos con PGlite (WASM, CPU-bound) en paralelo se pelean por
    // los cores; con maxForks acotado el wall-clock total baja en máquinas
    // chicas o cargadas.
    poolOptions: {
      forks: {
        maxForks: 4,
      },
    },
  },
});
