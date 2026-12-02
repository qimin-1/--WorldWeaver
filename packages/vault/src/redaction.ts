/**
 * Leak checks for secret material (§23.7, §43.8).
 *
 * Two helpers, deliberately small:
 *
 *  - `maskSecret` renders a value for a human — enough to recognise which secret it is, never
 *    enough to use it.
 *  - `assertNoMaterial` is the tripwire used in tests and before writing an event or a log line:
 *    it fails loudly when a known secret appears verbatim in something about to be persisted.
 *
 * The tripwire only knows secrets it is told about. It is a safety net for the paths we test,
 * not a proof about every string in the system; the real guarantee is that material is never
 * passed to the event, log or projection layers in the first place.
 */

/** Shortest material worth scanning for: anything shorter would match ordinary text by chance. */
const MIN_SCANNABLE_LENGTH = 8;

export function maskSecret(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return '(empty)';
  if (trimmed.length <= 8) return '••••••••';
  return `${'•'.repeat(8)}${trimmed.slice(-4)}`;
}

export function findMaterialLeak(value: unknown, materials: readonly string[]): string | null {
  const scan = materials.filter((item) => item.length >= MIN_SCANNABLE_LENGTH);
  if (scan.length === 0) return null;

  const text = typeof value === 'string' ? value : safeJson(value);
  if (text === null) return null;

  for (const material of scan) {
    if (text.includes(material)) return material;
  }
  return null;
}

export function assertNoMaterial(
  value: unknown,
  materials: readonly string[],
  where: string,
): void {
  const leaked = findMaterialLeak(value, materials);
  if (leaked !== null) {
    // The message names the location, never the material.
    throw new Error(`secret material would have been written to ${where}`);
  }
}

function safeJson(value: unknown): string | null {
  try {
    return JSON.stringify(value) ?? null;
  } catch {
    return null;
  }
}
