/**
 * Validación de uuid v4/v5 en formato estándar. Los ids que llegan del
 * contrato MCP se validan ANTES de tocar una query: un uuid malformado
 * contra una columna `uuid` produce un error de sintaxis de PG que
 * `guard` mapearía a `internal`, cuando el contrato espera `validation`
 * (review H5, P1-2).
 */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}