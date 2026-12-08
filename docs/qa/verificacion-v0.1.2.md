# Verificación de release — v0.1.2

- **Tag anotado `v0.1.2`** sobre el commit de release **`01e1b36`**; `main` avanzó después
  con commits solo-docs (verificación y backlog, sin cambios de código).
- **Versión**: `package.json` = lock = `amh --version` = **0.1.2**; MCP `serverInfo.version` = **0.1.2**.
- **Hub**: pid `1709985` (ad hoc, setsid), `GET /ui` 200, MCP `initialize` 200.
- **Gates**: `typecheck` OK · `lint` OK · `npm test` **352/352**.
- **Backup pre-rebuild**: `~/amh-pre-rebuild-2026-12-08.tar` (41 MB, sin models).

## Rebuild narrativo (datos)

| Check | Resultado |
|---|---|
| `profile` vigente | `version = 1`, **sin “Toby”/“perro”**; LiteLLM 4000 legítimo presente |
| `topic_tracks` | 11 tracks, **0** con “Toby” |
| `track_evidence` ↔ `disputed|debunked` | **0 filas** (pre-rebuild: 10 = 1 disputed + 9 debunked, verificado desde el backup) |
| `records` / `raw_entries` | 42 / 9 intactos |
| `profile_history` | 4 filas: v1 viejo, v2, v3 (con Toby, auditoría) y v1 nuevo |

## Notas (P3, backlog)

- `profile_history` quedó con **dos `version = 1`** (reset); si importa la monotonía, subir la versión del nuevo profile o marcar el reset.
- El rebuild limpió la evidencia global porque se borraron los tracks; el backlog mantiene la poda global en `runTracks` para futuros debunks (la corrida de 5c sola solo podó 6/10).
- Deuda abierta: 007 (drop `tsv`), R2/R3, F6 (flake), `ñ→n`, y el epic 5d (`search.min_similarity` + `origen`).

## Cierre

Plan QA cerrado: Pasos 1–4, 5a, 5b y 5c en `v0.1.2`; 5d es trabajo posterior opcional. El hub es ad hoc en este entorno (muere con la sesión).
