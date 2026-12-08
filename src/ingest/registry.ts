// Registry de adapters: dónde vive el historial de cada agente y cómo se
// detecta. Agregar un harness nuevo = agregar un adapter acá; nada más del
// pipeline cambia (docs/ingesta.md).
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { claudeAdapter } from "./adapters/claude.js";
import { codexAdapter } from "./adapters/codex.js";
import { genericAdapter } from "./adapters/generic.js";
import { piAdapter } from "./adapters/pi.js";
import type { IngestAdapter } from "./format.js";

/** Adapters con detección automática (los que el producto conoce). */
export const ADAPTERS: readonly IngestAdapter[] = [
  piAdapter,
  claudeAdapter,
  codexAdapter,
];

/** Fallback para directorios que el usuario apunta a mano. */
export const FALLBACK_ADAPTER = genericAdapter;

/** Fuente concreta a escanear: un adapter + un directorio. */
export interface SourceSpec {
  adapter: IngestAdapter;
  dir: string;
  /** true si vino de `--dir` (fuente que el usuario declaró). */
  explicit: boolean;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Fuentes a escanear. La detección corre en CADA corrida (no solo en
 * `init`): si el usuario empieza a usar un harness nuevo que ya tiene
 * adapter, aparece solo en la próxima ingesta.
 *
 * `--dir` nunca se adivina: si el directorio cae dentro de la raíz de un
 * adapter conocido se usa ese adapter; si no, el fallback genérico.
 */
export function detectSources(
  home: string,
  extraDirs: readonly string[] = [],
): SourceSpec[] {
  const out: SourceSpec[] = [];
  const seen = new Set<string>();
  const roots = ADAPTERS.map((a) => ({ adapter: a, root: a.root(home) })).filter(
    (r): r is { adapter: IngestAdapter; root: string } => r.root !== null,
  );

  for (const { adapter, root } of roots) {
    if (!isDir(root)) continue;
    const abs = path.resolve(root);
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push({ adapter, dir: abs, explicit: false });
  }

  for (const dir of extraDirs) {
    const abs = path.resolve(dir);
    if (seen.has(abs)) continue;
    seen.add(abs);
    // ¿El directorio pertenece a un adapter conocido? (mismo árbol)
    const owner = roots.find(
      ({ root }) => abs === path.resolve(root) || abs.startsWith(path.resolve(root) + path.sep),
    );
    out.push({
      adapter: owner ? owner.adapter : FALLBACK_ADAPTER,
      dir: abs,
      explicit: true,
    });
  }

  return out;
}

/**
 * Directorios de sistema con archivos efímeros. Único filtro automático de
 * la ingesta: es el único path que no requiere adivinar nada.
 */
export function isTempPath(p: string, tmpdir = path.resolve("/tmp")): boolean {
  if (!p) return false;
  const abs = path.resolve(p);
  const candidates = [
    path.resolve(tmpdir),
    "/tmp",
    "/var/folders", // macOS
    "/private/var/folders",
    "/dev/shm",
  ];
  if (process.env.TEMP) candidates.push(path.resolve(process.env.TEMP));
  if (process.env.TMPDIR) candidates.push(path.resolve(process.env.TMPDIR));
  for (const c of candidates) {
    if (abs === c || abs.startsWith(c + path.sep)) return true;
  }
  return false;
}

/** `true` si el directorio existe (para no reportar orígenes fantasma). */
export function dirExists(p: string): boolean {
  return Boolean(p) && existsSync(p) && isDir(p);
}
