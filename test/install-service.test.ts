// H8: generación de la unit systemd para `amh install-service`.
//
// Regresión del hallazgo P1/P2: el `ExecStart` generado previously rompía con
// paths que contienen espacios (systemd parte por whitespace) y con `%`
// (specifier de systemd). Aquí se fija el quoting/escaping y que el comando
// solo GENERA la unit (no la habilita), según D14.
import { describe, it, expect } from "vitest";
import { systemdQuote, buildServiceUnit } from "../src/systemd.js";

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
