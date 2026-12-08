// Módulo neutro del guard SSRF de probes (N3, review residuals): los
// helpers de IPs/rangos viven acá —no en `settings/probe.ts`— para que
// `config.ts` (el módulo más bajo del layering) pueda validar
// `probe_allowed_hosts` sin importar de `settings/` (hoy no hay ciclo,
// pero `settings/probe.ts` importa `curator/providers.ts` y acercaba un
// ciclo futuro). Sin dependencias de runtime salvo `node:url`... nada:
// solo strings.

export function isIPv4(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

export function ipv4Bytes(host: string): number[] | null {
  const parts = host.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return null;
  }
  return parts;
}

/** `cidr` en notación "a.b.c.d/prefijo"; compara los primeros `prefijo` bits. */
export function inCidr(bytes: number[], cidr: string): boolean {
  const [base, bitsStr] = cidr.split("/");
  const bits = Number(bitsStr);
  const net = ipv4Bytes(base);
  if (!net) return false;
  for (let i = 0; i < 4; i++) {
    const nBits = Math.min(8, Math.max(0, bits - i * 8));
    if (nBits === 0) break;
    const mask = (0xff << (8 - nBits)) & 0xff;
    if ((bytes[i]! & mask) !== (net[i]! & mask)) return false;
  }
  return true;
}

/** Rangos SIEMPRE bloqueados (metadata / link-local / CGNAT). */
export function isBlockedIPv4(host: string): boolean {
  const bytes = ipv4Bytes(host);
  if (!bytes) return false;
  return (
    inCidr(bytes, "169.254.0.0/16") || // AWS/GCP/Azure metadata
    host === "100.100.100.200" || // metadata Alibaba
    inCidr(bytes, "100.64.0.0/10") // CGNAT (RFC 6598)
  );
}

export function isLoopbackIPv4(host: string): boolean {
  const bytes = ipv4Bytes(host);
  return bytes ? inCidr(bytes, "127.0.0.0/8") : false;
}

export function isPrivateIPv4(host: string): boolean {
  const bytes = ipv4Bytes(host);
  if (!bytes) return false;
  return (
    inCidr(bytes, "10.0.0.0/8") ||
    inCidr(bytes, "172.16.0.0/12") ||
    inCidr(bytes, "192.168.0.0/16")
  );
}

/**
 * IPv6 IPv4-mapeada → la v4 subyacente en forma dotted, o null si no lo es.
 * Acepta las dos formas que produce el parser (`::ffff:169.254.169.254`
 * y la normalizada `::ffff:a9fe:a9fe`). R4: la allowlist debe poder
 * matchear la v4 subyacente (el operador escribe "10.0.0.5", no
 * "::ffff:a00:5").
 */
export function mappedIPv4Dotted(ip: string): string | null {
  const m =
    /^::ffff:(?:(\d{1,3}(?:\.\d{1,3}){3})|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(
      ip,
    );
  if (!m) return null;
  if (m[1]) return m[1];
  const hi = parseInt(m[2]!, 16);
  const lo = parseInt(m[3]!, 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * R7 (defensa en profundidad): true si `host` es una IP literal (o IPv4
 * mapeada) en un rango SIEMPRE bloqueado para probes (metadata,
 * link-local, CGNAT). La allowlist nunca lo habilita; validarlo temprano
 * (config) da un error claro en vez de un rechazo en cada probe.
 * Solo literales: los hostnames que resuelven a rangos bloqueados los
 * atrapa `assertProbeUrl` en probe-time (la validación de config no
 * resuelve DNS).
 *
 * N1 (review residuals): las formas IPv6 expandidas (`fd00:0ec2:0:0:0:0:0:254`)
 * se normalizan con el parser de URLs antes de comparar, con el mismo
 * criterio que el guard en runtime.
 */
export function isBlockedProbeHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const v4 = mappedIPv4Dotted(h);
  if (v4) return isBlockedIPv4(v4);
  if (h.includes(":")) {
    // N1: normalizar la forma expandida/mayúscula vía el parser de URLs
    // (mismo criterio que usa el guard en runtime). Si no parsea, usar
    // el literal tal cual.
    let normalized: string;
    try {
      normalized = new URL(`http://[${h}]/`)
        .hostname.toLowerCase()
        .replace(/^\[|\]$/g, "");
    } catch {
      normalized = h;
    }
    if (/^fe[89ab]/.test(normalized)) return true; // fe80::/10 link-local
    if (normalized === "fd00:ec2::254") return true; // metadata AWS
    // N1-1: la IPv4-mapeada EXPANDIDA (`0:0:0:0:0:ffff:169.254.169.254`)
    // normaliza a `::ffff:a9fe:a9fe`; re-chequear la forma mapeada
    // después de normalizar (el primer chequeo corre sobre el literal).
    const v4Norm = mappedIPv4Dotted(normalized);
    if (v4Norm) return isBlockedIPv4(v4Norm);
    return false;
  }
  return isBlockedIPv4(h);
}
