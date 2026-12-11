// Autenticación de la UI: clave del operador + sesiones.
//
// Modelo (genérico, sin acoplar a ningún stack):
// - La PRIMERA vez que se abre la UI (sin clave configurada) se muestra una
//   pantalla de alta (`/ui/setup`) para asignar una clave. Hasta que eso
//   ocurra, el resto de /ui redirige ahí.
// - Después, cada sesión vive en una cookie HttpOnly con un id opaco; el
//   servidor guarda la expiración (TTL deslizante, `config.auth.session_ttl_ms`).
//   Cuando vence (o se cierra el navegador / se pulsa «Cerrar sesión»), la
//   próxima request vuelve a pedir la clave.
// - La clave NUNCA se guarda en claro: hash scrypt con salt aleatorio.
//
// Las sesiones viven en memoria a propósito: al reiniciar el hub todas las
// sesiones mueren y hay que re-ingresar la clave (comportamiento deseado).
// El costo es perder la sesión al reiniciar; el beneficio es que no hay
// estado que filtrar en disco.
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { getConfig, setConfig } from "../config.js";
import { ToolError } from "../memory/errors.js";

/** Longitud mínima de la clave del operador. */
export const MIN_PASSWORD_LEN = 8;
/** TTL de sesión default: 24 h (deslizante). */
export const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60_000;
/** Límites del TTL configurable (5 min .. 30 días). */
export const MIN_SESSION_TTL_MS = 5 * 60_000;
export const MAX_SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

/**
 * Hash de una clave: `scrypt$N,r,p$saltHex$hashHex`. scrypt con parámetros
 * razonables para un login local (costoso enough para frenar fuerza bruta
 * desde la red, invisible para el operador).
 */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N},${SCRYPT_R},${SCRYPT_P}$${salt.toString("hex")}$${key.toString("hex")}`;
}

/** Verificación en tiempo constante de una clave contra su hash guardado. */
export function verifyPassword(password: string, stored: string): boolean {
  const m = /^scrypt\$(\d+),(\d+),(\d+)\$([0-9a-f]+)\$([0-9a-f]+)$/.exec(
    stored ?? "",
  );
  if (!m) return false;
  try {
    const salt = Buffer.from(m[4], "hex");
    const want = Buffer.from(m[5], "hex");
    const got = scryptSync(password, salt, want.length, {
      N: Number(m[1]),
      r: Number(m[2]),
      p: Number(m[3]),
    });
    return got.length === want.length && timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

interface AuthConfig {
  password_hash?: string | null;
  session_ttl_ms?: number;
  [key: string]: unknown;
}

/**
 * Superficie que consume la UI (Hono). `AuthService` la implementa contra la
 * base; los tests pueden inyectar un stub en memoria.
 */
export interface UiAuth {
  /** ¿Ya se asignó una clave? (false → la UI muestra el alta). */
  isConfigured(): Promise<boolean>;
  /** Crea una sesión nueva y devuelve su id opaco. */
  createSession(): Promise<string>;
  /** true si el id es válido; DESLIZA el TTL (sesión activa = no vence). */
  validateSession(id: string): Promise<boolean>;
  destroySession(id: string): Promise<void>;
  ttlMs(): Promise<number>;
  /**
   * Alta/cambio de clave. `current` es obligatorio si ya hay una clave
   * (cambio); en el alta inicial no. Lanza ToolError("validation").
   */
  setPassword(next: string, confirm: string, current?: string): Promise<void>;
  /** Verifica una clave contra la guardada (login). */
  checkPassword(password: string): Promise<boolean>;
}

/**
 * AuthService persistido contra la tabla `config` (clave `auth`). Las sesiones son
 * un Map en memoria con expiración; se podan perezosamente en cada acceso.
 */
export class AuthService implements UiAuth {
  private readonly sessions = new Map<string, { expiresAt: number }>();

  constructor(
    private readonly pg: PGlite,
    private readonly opts: { now?: () => number } = {},
  ) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private async read(): Promise<AuthConfig> {
    return ((await getConfig(this.pg, "auth")) as AuthConfig | null) ?? {};
  }

  async isConfigured(): Promise<boolean> {
    const h = (await this.read()).password_hash;
    return typeof h === "string" && h.length > 0;
  }

  async ttlMs(): Promise<number> {
    const t = (await this.read()).session_ttl_ms;
    return typeof t === "number" && Number.isInteger(t) && t >= MIN_SESSION_TTL_MS
      ? t
      : DEFAULT_SESSION_TTL_MS;
  }

  /**
   * Alta inicial o cambio de clave. Validaciones: largo mínimo, confirmación
   * coincidente y —si ya hay clave— la actual correcta.
   */
  async setPassword(
    next: string,
    confirm: string,
    current?: string,
  ): Promise<void> {
    const cfg = await this.read();
    const configured =
      typeof cfg.password_hash === "string" && cfg.password_hash.length > 0;
    const errors: string[] = [];
    const pw = typeof next === "string" ? next : "";
    if (pw.length < MIN_PASSWORD_LEN) {
      errors.push(`la clave debe tener al menos ${MIN_PASSWORD_LEN} caracteres`);
    }
    if (pw !== confirm) errors.push("las claves no coinciden");
    if (configured) {
      if (
        typeof current !== "string" ||
        current.length === 0 ||
        !verifyPassword(current, cfg.password_hash as string)
      ) {
        errors.push("la clave actual es incorrecta");
      }
    }
    if (errors.length > 0) {
      throw new ToolError("validation", errors.join("; "));
    }
    await setConfig(this.pg, "auth", {
      ...cfg,
      password_hash: hashPassword(pw),
    });
    // Cambio de clave: todas las sesiones existentes mueren (si alguien robó
    // una cookie, cambia la clave → pierde el acceso).
    this.sessions.clear();
  }

  async checkPassword(password: string): Promise<boolean> {
    const h = (await this.read()).password_hash;
    if (typeof h !== "string" || h.length === 0) return false;
    return verifyPassword(password, h);
  }

  async createSession(): Promise<string> {
    this.prune();
    const id = randomBytes(32).toString("base64url");
    this.sessions.set(id, { expiresAt: this.now() + (await this.ttlMs()) });
    return id;
  }

  async validateSession(id: string): Promise<boolean> {
    const s = this.sessions.get(id);
    if (s === undefined) return false;
    if (s.expiresAt <= this.now()) {
      this.sessions.delete(id);
      return false;
    }
    // TTL deslizante: mientras la sesión se use, no vence.
    s.expiresAt = this.now() + (await this.ttlMs());
    return true;
  }

  async destroySession(id: string): Promise<void> {
    this.sessions.delete(id);
  }

  /** Sesiones vivas (para diagnóstico/tests). */
  sessionCount(): number {
    this.prune();
    return this.sessions.size;
  }

  private prune(): void {
    const now = this.now();
    for (const [id, s] of this.sessions) {
      if (s.expiresAt <= now) this.sessions.delete(id);
    }
  }
}
