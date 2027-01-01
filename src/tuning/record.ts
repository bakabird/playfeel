export function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export function parseRecord(text: unknown) {
  if (typeof text !== 'string') return;
  try {
    return record(JSON.parse(text));
  } catch {
    return undefined;
  }
}
