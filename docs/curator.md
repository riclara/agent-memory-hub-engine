# Contrato del curador — Agent Memory Hub

> Materializa D6, D9, D12. El curador no es un solo prompt: es un
> **pipeline por etapas** que alterna dos providers (D12):
> - `DecisionProvider` (Jev): decisiones tipadas + confianza calibrada.
> - `CuratorLLMProvider` (LLM local, OpenAI-compatible): solo generativo.
>
> Se dispara por schedule (`config.schedule`) o manualmente vía
> `run_curator` (D10). Cada corrida es un job en la tabla `jobs`
> (idempotente por watermark, reintentos seguros).

## Pipeline de una corrida

```
1. ingest      → leer raw_entries nuevos (hasta watermark)
2. candidatas  → embeddings: pares posibles duplicados / contradictorios
3. dictamen    → DecisionProvider decide cada par (confianza + umbral)
4. destilar    → CuratorLLM: raw → records nuevos tipados
5. reconciliar → store / skip / update / merge (NapMem)
6. estados     → promover backed/verified por corroboración
7. tracks      → CuratorLLM: consolidar records en topic tracks (≤20)
8. profile     → CuratorLLM: refrescar profile (budget + validación)
```

Las etapas 7 y 8 solo corren si hay records nuevos desde la última
corrida de tracks/profile (triggers estilo NapMem, pero evaluados en
batch, no en vivo).

---

## Etapa 2 — Candidatas (sin LLM, solo SQL + embeddings)

- **Posibles duplicados**: para cada raw nuevo, top-K records por
  coseno ≥ `dedupe.candidate_threshold` (default 0.85 — más laxo que
  el 0.92 de `remember`, que es para escribir; acá el juez es Jev).
- **Posibles contradicciones**: records nuevos/recientes contra los
  top-K por similitud (las contradicciones son semanticamente
  cercanas pero opuestas — el embedding las propone, Jev dictamina).
- **Corroboraciones**: records con `feedback.useful` pendiente de
  consolidar → candidatos a promoción.

## Etapa 3 — Dictamen (DecisionProvider / Jev)

Por cada par candidato, una pregunta tipada. Salidas esperadas:

| Pregunta | Salida | Acciones |
|---|---|---|
| ¿dup? | `{duplicate: bool, action: store\|skip\|update\|merge, confidence}` | skip → no crear; merge/update → `merged_into` + provenance unida |
| ¿contradiction? | `{contradicts: bool, confidence}` | alto → relación `contradicts` + ambos a `disputed` |
| ¿corroboration? | `{corroborates: bool, confidence}` | alto → suma corroboración (etapa 6) |
| ¿tipo? | `{type: record_type, confidence}` | para records destilados sin tipo claro |

**Umbrales de confianza** (`config.decision.thresholds`):
- `confidence ≥ high` → acción autónoma (se aplica y se audita,
  actor=`curator:decision`). Incluye promoción de estado hasta
  `verified` (D13: el curador puede verificar solo con confianza alta).
- `low ≤ confidence < high` → **cola de revisión** (`review_items`,
  D13): se conserva la candidata con su evidencia y confianza; nunca
  se borra ni se aplica en silencio.
- `confidence < low` → se ignora el par **solo si** no hay otra señal
  relevante; si el par involucra contradicción posible, igual va a
  revisión (preferimos ruido revisable a perder una contradicción).

## Etapa 4 — Destilación (CuratorLLM)

Entrada: lotes de raw entries nuevos (agrupados por sesión/tema).
Salida: lista de records candidatos:

```json
{
  "records": [
    {
      "texto": "...",
      "tipo": "fact|event|instruction|preference|decision|link",
      "keywords": ["..."],
      "raw_ids": ["uuid", "..."],       // provenance obligatoria
      "accion": "store|update|merge",
      "target_id": "uuid | null"        // si update/merge
    }
  ]
}
```

Reglas del prompt:
- Prohibido inventar: todo record debe citar `raw_ids` reales del lote.
- Preferir menos records mejores: si un raw no destila nada útil,
  devolver lista vacía (skip).
- Texto en el idioma original del material (mixto es/en, D3).

Los records destilados entran como `learning` (D9) y pasan por la
etapa 3 como candidatos de duplicado contra los existentes **antes**
de insertarse (misma ronda o la siguiente).

## Etapa 6 — Transiciones de estado (mixta)

- Contabiliza corroboraciones distintas (feedback + dictámenes Jev).
- Regla propuesta (configurable):
  - ≥2 corroboraciones distintas → `backed`.
  - Dictamen de corroboración con `confidence ≥ high` → `verified`
    (el curador puede promover solo; toda promoción queda auditada y
    es visible en la UI/`review_queue` como historial).
- Toda transición escribe `record_state_changes` con actor=`curator`
  y justificación derivada del dictamen.

## Etapas 7–8 — Tracks y profile (CuratorLLM)

- **Tracks**: consolida records relacionados en ≤20 topic tracks
  (titulo, resumen, narrativa MD). Evidencia vía `track_evidence`.
  Actualiza existentes o crea; no borra tracks (archivo = fase 2).
- **Profile**: revisa el contenido actual bajo budget de largo; si la
  salida no valida (longitud/formato), se descarta y queda la versión
  anterior (`profile_history.valid=false`, D7/schema §10).

## Jobs y operación

- `jobs.kind=curate`: payload `{"watermark_raw_id": "..."}` — procesa
  solo raws posteriores al watermark; al terminar guarda el nuevo.
- `jobs.kind=reindex`: re-vectoriza todo (cambio de modelo de
  embeddings, D4). Bloquea escrituras durante su corrida.
- `jobs.kind=validate`: valida configuración (modelo/dim vs data, D4;
  URLs de providers) — corre al arrancar el hub.
- Reintentos: job `failed` se puede reencolar; la idempotencia por
  watermark + dictámenes auditados evita doble procesamiento.
- Si un provider cae a mitad de corrida: la corrida queda `failed` con
  error; lo hecho hasta el watermark es consistente (raws no se
  pierden, se reintentan).

## Mapeo con `run_curator` (D10)

`{ "tareas": ["destilar","reconciliar","tracks","profile","estados"] }`
filtra etapas del pipeline (default: todas las pendientes). El resumen
de salida cuenta trabajos por etapa.