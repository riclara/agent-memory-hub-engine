# Agent Memory Hub

Hub de memoria a largo plazo para agentes. Un servicio que corre como
proceso único (MCP por Streamable HTTP + interfaz web de solo lectura)
con **Postgres embebido (PGlite + pgvector)** y **embeddings in-process**
— cero Docker, cero bases de datos gestionadas.

Diseño basado en [NapMem](https://arxiv.org/abs/2607.05794)
(navegación sobre pirámide de memoria) y el concepto
[Knowledge Engine](https://hex.tech/blog/knowledge-engine/)
(estados epistémicos + curador programado + cola de revisión).
Docs completos en [`docs/`](docs/).

## Características

- **Pirámide de 4 capas**: raw entries → records tipados → topic
  tracks → profile.
- **Retrieval híbrido**: pgvector + FTS combinados con RRF.
- **Estados epistémicos** por record: `learning`, `backed`, `verified`,
  `disputed`, `debunked` — nunca se borra, el conocimiento disputado
  se muestra con las dos caras.
- **Curador en background** (schedule o manual): destila, reconcilia y
  actualiza tracks/profile usando un LLM externo OpenAI-compatible
  (Qwen/DeepSeek) + decisiones tipadas (Jev) con umbrales de confianza.
- **Interfaz web de solo lectura** para navegar las memorias como MD.

## Instalación

```sh
npm install -g agent-memory-hub
amh init      # crea data dir, aplica migraciones, cachea el modelo
amh start     # arranca el hub (UI en http://127.0.0.1:8787/ui)
amh doctor    # diagnostica todo
```

Requiere Node >= 22 (probado en la LTS vigente).

La **interfaz web de solo lectura** (H7) se sirve en `/ui` desde el mismo
proceso del hub (`amh start`): navegar records, raws, topic tracks,
profile, búsqueda híbrida y la cola de revisión. Si `config.server.token`
está definido, `/ui` lo exige (header `Authorization: Bearer`, cookie o
`?token=`). La escritura y la resolución de revisión siguen vía MCP.

## Desarrollo

```sh
npm install
npm run dev -- init --data-dir .data   # inicializar en dev
npm run dev -- start --data-dir .data
npm test                               # suite completa (h2/h3 usan el
                                       # modelo real; primera corrida
                                       # descarga el modelo)
npm run test:hermetic                  # solo tests sin red ni modelo
                                       # (fake embeddings)
npm run typecheck                      # tsc src + test
npm run lint                           # eslint
```

## Estado

Fase inicial (H1–H7 + refactor de arquitectura cerrados; H8 — transporte
MCP HTTP + empaquetado — en curso). Ver [`docs/plan.md`](docs/plan.md)
para el plan por hitos y [`docs/diseno.md`](docs/diseno.md) para las
decisiones (D1–D14).

## Licencia

MIT — ver [LICENSE](LICENSE).