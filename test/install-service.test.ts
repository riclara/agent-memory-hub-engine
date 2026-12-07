// H8: generación de la unit systemd para `amh install-service`.
//
// Regresión del hallazgo P1/P2: el `ExecStart` generado previously rompía con
// paths que contienen espacios (systemd parte por whitespace) y con `%`
// (specifier de systemd). Aquí se fija el quoting/escaping y que el comando
// solo GENERA la unit (no la habilita), según D14.
//
// Re-review P2: además se verifica la unit con `systemd-analyze verify`
// real (el reviewer lo hizo manualmente; ahora es automático). D14: la
// decisión es SOLO generar — el CLI imprime los comandos `systemctl` para
// que el operador los corra (no hay side-effects en containers/CI sin
// systemd de usuario).
import { describe, it, expect } from "vitest";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { systemdQuote, buildServiceUnit } from "../src/systemd.js";

const execFileAsync = promisify(execFile);

describe("install-service: systemdQuote", () => {
  it("escapa % como %% (specifier de systemd)", () => {
    expect(systemdQuote("/home/user/50%/hub")).toBe("/home/user/50%%/hub");
  });

  it("cita los argumentos con espacios", () => {
    expect(systemdQuote("/home/my user/hub")).toBe('"/home/my user/hub"');
  });

  it("deja sin comillas los paths simples", () => {
    expect(systemdQuote("/usr/bin/node")).toBe("/usr/bin/node");
  });
});

describe("buildServiceUnit", () => {
  const base = {
    execPath: "/usr/bin/node",
    cliPath: "/opt/amh/dist/cli.js",
    dataDir: "/opt/amh/data",
  };

  it("genera una unit con las tres secciones y hardening", () => {
    const unit = buildServiceUnit(base);
    for (const section of ["[Unit]", "[Service]", "[Install]"]) {
      expect(unit).toContain(section);
    }
    expect(unit).toContain("ExecStart=");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("NoNewPrivileges=true");
    expect(unit).toContain("PrivateTmp=true");
    expect(unit).toContain("WantedBy=default.target");
  });

  it("cita en ExecStart los paths con espacios", () => {
    const unit = buildServiceUnit({
      ...base,
      cliPath: "/home/my user/amh/dist/cli.js",
      dataDir: "/home/my user/hub data",
    });
    const execLine =
      unit.split("\n").find((l) => l.startsWith("ExecStart=")) ?? "";
    expect(execLine).toContain('"/home/my user/amh/dist/cli.js"');
    expect(execLine).toContain('"/home/my user/hub data"');
  });

  it("escapa % en el data-dir", () => {
    const unit = buildServiceUnit({ ...base, dataDir: "/srv/50%/hub" });
    expect(unit).toContain("/srv/50%%/hub");
  });
});

describe("install-service: la unit generada pasa systemd-analyze verify", () => {
  it("verify no reporta quejas sobre la unit generada (paths con espacios y %)", async () => {
    // systemd-analyze puede no existir en entornos mínimos → se omite.
    const probe = await execFileAsync("systemd-analyze", ["--version"]).catch(
      () => null,
    );
    if (probe === null) return;

    const dir = await mkdtemp(path.join(os.tmpdir(), "amh-unit-"));
    try {
      const unitPath = path.join(dir, "amh-test.service");
      // Stress real: execPath con binario REAL (verify comprueba que sea
      // ejecutable) + cliPath/dataDir con espacios y `%` a la vez.
      const unit = buildServiceUnit({
        execPath: process.execPath,
        cliPath: path.join(dir, "my cli.js"),
        dataDir: path.join(dir, "data 50%"),
      });
      await writeFile(unitPath, unit);

      let out = "";
      try {
        const r = await execFileAsync("systemd-analyze", ["verify", unitPath]);
        out = `${r.stdout}${r.stderr}`;
      } catch (e) {
        // `verify` puede salir ≠ 0 por unidades del SISTEMA ajenas (ruido del
        // entorno); lo que importa es que NO se queje de NUESTRA unit.
        const err = e as { stdout?: string; stderr?: string };
        out = `${err.stdout ?? ""}${err.stderr ?? ""}`;
      }
      expect(out).not.toContain("amh-test.service");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
