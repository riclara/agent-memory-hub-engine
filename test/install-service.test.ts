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
    // Gap #2 de docs/produccion.md: el hub es un daemon; `on-failure`
    // dejaba el servicio muerto tras un apagado "limpio" inesperado.
    expect(unit).toContain("Restart=always");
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

describe("install-service --system (gap #1 de docs/produccion.md)", () => {
  const base = {
    execPath: "/usr/bin/node",
    cliPath: "/opt/amh/dist/cli.js",
    dataDir: "/var/lib/amh",
    system: true,
  };

  it("corre como servicio del host: User/Group y multi-user.target", () => {
    const unit = buildServiceUnit({ ...base, user: "amh" });
    expect(unit).toContain("User=amh");
    expect(unit).toContain("Group=amh");
    expect(unit).toContain("WantedBy=multi-user.target");
    expect(unit).not.toContain("default.target");
    // La red tiene que estar arriba antes de abrir el data dir.
    expect(unit).toContain("After=network-online.target");
  });

  it("Group default = usuario; overrides explícitos mandan", () => {
    expect(buildServiceUnit({ ...base, user: "hub" })).toContain("Group=hub");
    const u = buildServiceUnit({ ...base, user: "hub", group: "hubgrp" });
    expect(u).toContain("User=hub");
    expect(u).toContain("Group=hubgrp");
  });

  it("MemoryMax solo si se pide", () => {
    expect(buildServiceUnit({ ...base })).not.toContain("MemoryMax");
    expect(buildServiceUnit({ ...base, memoryMax: "512M" })).toContain(
      "MemoryMax=512M",
    );
  });

  it("ExecStartPost con /health cuando se pasa --health-port", () => {
    expect(buildServiceUnit({ ...base })).not.toContain("ExecStartPost");
    const u = buildServiceUnit({ ...base, healthPort: 8787 });
    expect(u).toContain("ExecStartPost=");
    expect(u).toContain("http://127.0.0.1:8787/health");
  });

  it("la unit de sistema también pasa systemd-analyze verify", async () => {
    const probe = await execFileAsync("systemd-analyze", ["--version"]).catch(
      () => null,
    );
    if (probe === null) return;
    const dir = await mkdtemp(path.join(os.tmpdir(), "amh-unit-sys-"));
    try {
      const unitPath = path.join(dir, "amh-sys.service");
      await writeFile(
        unitPath,
        buildServiceUnit({
          execPath: process.execPath,
          cliPath: path.join(dir, "my cli.js"),
          dataDir: path.join(dir, "data 50%"),
          system: true,
          user: "amh",
          memoryMax: "256M",
          healthPort: 8787,
        }),
      );
      let out = "";
      try {
        const r = await execFileAsync("systemd-analyze", ["verify", unitPath]);
        out = `${r.stdout}${r.stderr}`;
      } catch (e) {
        const err = e as { stdout?: string; stderr?: string };
        out = `${err.stdout ?? ""}${err.stderr ?? ""}`;
      }
      expect(out).not.toContain("amh-sys.service");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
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
