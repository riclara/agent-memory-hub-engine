// Redacción de secretos ANTES de guardar.
//
// Sin esto, ingerir transcripts mete claves privadas en `raw_entries` para
// siempre (medido en un corpus real: 18 claves PEM, 59 `sk-…`, 6 `AKIA…`).
// Se aplica al texto y también al que se embebe: si el secreto entra al
// vector, la búsqueda lo puede devolver.
//
// No es un filtro perfecto ni pretende serlo: es una barrera determinista
// con reglas explícitas (SECRET_PATTERNS) + el contenido de bloques
// `<private>`. Lo que no matchea, se guarda; por eso la retención (180 días,
// truncado con digest) sigue siendo parte del diseño.
import { SECRET_PATTERNS } from "./format.js";

export interface RedactResult {
  text: string;
  /** Cuántas veces se aplicó cada regla. */
  hits: Record<string, number>;
}

/** `true` si el texto quedaría igual (no hay nada que redactar). */
export function isClean(text: string): boolean {
  for (const rx of Object.values(SECRET_PATTERNS)) if (rx.test(text)) return false;
  return !/<private>/i.test(text);
}

export function redactText(text: string): RedactResult {
  const hits: Record<string, number> = {};
  let out = text;

  // 1. Bloques <private>…</private>: se descarta el contenido entero.
  out = out.replace(/<private>[\s\S]*?<\/private>/gi, () => {
    hits["private-tag"] = (hits["private-tag"] ?? 0) + 1;
    return "[private]";
  });

  // 2. Patrones de secretos. Se reconstruye el regex con `g` porque los
  // compartidos no llevan flag (se usan con `.test()` en el scan).
  for (const [name, rx] of Object.entries(SECRET_PATTERNS)) {
    if (name === "private-tag") continue; // ya tratado arriba
    const global = new RegExp(rx.source, rx.flags.includes("g") ? rx.flags : rx.flags + "g");
    out = out.replace(global, () => {
      hits[name] = (hits[name] ?? 0) + 1;
      return `[REDACTED:${name}]`;
    });
  }

  // 3. Si el bloque de una clave privada quedó partido (sin END), el patrón
  // de una sola línea no lo cubre: se corta desde el BEGIN hasta el final
  // del texto. Preferimos perder el resto del turno a guardar una clave.
  const begin = out.search(/BEGIN [A-Z ]*PRIVATE KEY/);
  if (begin !== -1) {
    hits["private-key"] = (hits["private-key"] ?? 0) + 1;
    out = out.slice(0, begin) + "[REDACTED:private-key]";
  }

  return { text: out, hits };
}
