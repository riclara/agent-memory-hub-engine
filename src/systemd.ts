/**
 * Generación de la unit systemd para `amh install-service` (H8).
 *
 * Systemd trata `%` como specifier (se escapa duplicándolo) y parte
 * `ExecStart` por whitespace sin comillas, así que los argumentos con
 * espacios se cita. Todo puro y testeable (no toca el filesystem).
 */

/** Escapa un argumento para `ExecStart`: `%`→`%%`, y lo cita si tiene espacios. */
export function systemdQuote(arg: string): string {
  const s = arg.replace(/%/g, "%%");
  return /\s/.test(s) ? `"${s}"` : s;
}

export interface ServiceUnitInput {
  /** Binario de node (process.execPath). */
  execPath: string;
  /** Ruta absoluta al CLI construido (dist/cli.js). */
  cliPath: string;
  /** Directorio de datos del hub. */
  dataDir: string;
  /**
   * Unit de SISTEMA (`/etc/systemd/system`, corre como servicio del host)
   * en vez de unit de usuario. Suma `User=`/`Group=`/`WantedBy=multi-user`.
   */
  system?: boolean;
  /** Usuario del servicio (solo `system`). Default: `amh`. */
  user?: string;
  /** Grupo del servicio (solo `system`). Default: el mismo usuario. */
  group?: string;
  /** `MemoryMax=` de systemd (solo `system`), p. ej. `512M`. */
  memoryMax?: string;
  /** Puerto del bind, para el `ExecStartPost` de `/health`. */
  healthPort?: number;
  /** Host del bind (default 127.0.0.1). */
  healthHost?: string;
}

/** Secciones de la unit: usuario (default) o sistema. */
export function buildServiceUnit(input: ServiceUnitInput): string {
  const system = input.system === true;
  const execStart = [
    systemdQuote(input.execPath),
    systemdQuote(input.cliPath),
    "start",
    "--data-dir",
    systemdQuote(input.dataDir),
  ].join(" ");

  const unit = system
    ? `[Unit]
Description=Agent Memory Hub Engine (MCP + UI)
# En una unit de sistema la red tiene que estar arriba antes de abrir el
# data dir: si no, la descarga del modelo falla y el hub arranca degradado.
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${input.user ?? "amh"}
Group=${input.group ?? input.user ?? "amh"}`
    : `[Unit]
Description=Agent Memory Hub Engine (MCP + UI)
After=network.target

[Service]
Type=simple`;

  const lines = [unit, `ExecStart=${execStart}`];
  // Gap #2 de docs/produccion.md: el hub es un daemon; si sale con 0 (o
  // cualquier código) systemd lo tiene que levantar igual. `on-failure`
  // dejaba el servicio muerto tras un apagado "limpio" inesperado.
  lines.push("Restart=always");
  lines.push("RestartSec=5");
  lines.push("NoNewPrivileges=true");
  lines.push("PrivateTmp=true");
  if (system && input.memoryMax !== undefined) {
    lines.push(`MemoryMax=${input.memoryMax}`);
  }
  if (input.healthPort !== undefined && input.healthPort > 0) {
    const host = input.healthHost ?? "127.0.0.1";
    // Falla y se reintenta si el hub no responde el health (gap #3).
    lines.push(
      `ExecStartPost=/bin/sh -c 'curl -fsS http://${host}:${input.healthPort}/health >/dev/null'`,
    );
  }
  lines.push(
    "",
    "[Install]",
    `WantedBy=${system ? "multi-user.target" : "default.target"}`,
    "",
  );
  return lines.join("\n");
}
