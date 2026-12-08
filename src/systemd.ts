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
}

/** Construye la unit systemd (de usuario) del hub. */
export function buildServiceUnit(input: ServiceUnitInput): string {
  const execStart = [
    systemdQuote(input.execPath),
    systemdQuote(input.cliPath),
    "start",
    "--data-dir",
    systemdQuote(input.dataDir),
  ].join(" ");
  return `[Unit]
Description=Agent Memory Hub Engine (MCP + UI)
After=network.target

[Service]
Type=simple
ExecStart=${execStart}
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=default.target
`;
}
