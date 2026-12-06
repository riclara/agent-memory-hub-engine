# Medición de latencia — embeddings in-process (H2)

Criterio de aceptación de H2: "latencia < 300 ms por texto en CPU".

## Metodología

- Modelo: `paraphrase-multilingual-MiniLM-L12-v2` (q8, ONNX vía
  transformers.js), 384 dims, normalizado.
- Máquina de desarrollo: Node v24.21.0 (LTS vigente), CPU x86-64.
- Cold: primer `embed()` del proceso (incluye carga del pipeline ONNX).
- Warm: lote de 20 textos tras un embed de calentamiento.

## Resultados (2026-12-05)

| Métrica | Valor |
|---|---|
| Cold start (carga del pipeline + primer embed) | ~3.600 ms |
| Warm, por texto (lote de 20) | ~1.8 ms |
| Tamaño del modelo en disco (q8) | ~130 MB |

## Conclusiones

- El criterio (< 300 ms/texto) se cumple con margen amplio en warm.
- El cold start (~3.6 s) ocurre una vez por proceso; por eso
  `amh init` cachea el modelo y `amh start` precalienta el provider
  (review M8): la primera query de un hub en marcha no paga la carga.
- El tamaño (~130 MB) confirma la decisión q8 sobre fp32 (~470 MB),
  documentada en D3.