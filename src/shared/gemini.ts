/** Empty means automatic. Only bare Gemini model IDs may enter URLs or preferences. */
export function normalizeGeminiModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const input = value.trim();
  if (!input) return '';
  const id = input.replace(/^models\//, '');
  return /^gemini-[a-z0-9][a-z0-9._-]{0,119}$/.test(id) ? id : undefined;
}
