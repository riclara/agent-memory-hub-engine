// Helper neutro de lectura de bodies con cap (P1-2/B2). Vive fuera de
// `settings/probe.ts` para que `curator/providers.ts` lo use sin crear un
// ciclo probe ↔ providers.

/** Lee a lo sumo `max` BYTES del body y cancela el stream (no `res.text()`). */
export async function readCapped(
  res: Response,
  max = 8192,
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  try {
    // El cap es por bytes leídos (no por caracteres decodificados): en
    // UTF-8 un carácter puede ocupar hasta 4 bytes y contar caracteres
    // permitiría un body ~4× del cap (nit del review P1-2).
    // R3 (deuda aceptada, review QA dic2026): un chunk puede hacer que
    // `bytesRead` sobrepase `max` hasta en un chunk (el stream se corta
    // al detectar el cap, pero no se trocea el chunk actual). Memoria
    // acotada por el tamaño del último chunk; el slice final devuelve a
    // lo sumo `max` caracteres.
    while (bytesRead < max) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      bytesRead += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const merged = new Uint8Array(bytesRead);
  let off = 0;
  for (const chunk of chunks) {
    merged.set(chunk, off);
    off += chunk.byteLength;
  }
  return new TextDecoder().decode(merged).slice(0, max);
}
