/** Parses stored JSON text, naming the corrupt record in the error. */
export function parseJson(value: string, context: string): unknown {
  try {
    return JSON.parse(value);
  } catch (error) {
    throw new Error(`${context} contains invalid JSON.`, { cause: error });
  }
}

/**
 * Parses a persisted JSON column for API serialisation. Non-string values
 * (SQL NULL or already-decoded values) are returned unchanged.
 */
export function parsePersistedJson(value: unknown, label: string): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${label} contains invalid persisted JSON.`);
  }
}
