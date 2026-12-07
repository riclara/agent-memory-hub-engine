// Helper neutro de lectura de bodies con cap (P1-2/B2). Vive fuera de
// `settings/probe.ts` para que `curator/providers.ts` lo use sin crear un
// ciclo probe ↔ providers.

/** Lee a lo sumo `max` bytes del body y cancela el stream (no `res.text()`). */
export async function readCapped(
  res: Response,
  max = 8192,
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  try {
    while (out.length < max) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return out.slice(0, max);
}
