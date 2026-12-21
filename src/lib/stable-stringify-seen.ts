// Key-sorted JSON that tolerates cycles through the shared `seen` set.
export function stableStringify(value: unknown, seen: WeakSet<object> = new WeakSet()): string {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)

  if (seen.has(value)) return '"[Circular]"'
  seen.add(value)

  try {
    if (Array.isArray(value)) return `[${value.map(entry => stableStringify(entry, seen)).join(',')}]`

    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))

    return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${stableStringify(entryValue, seen)}`).join(',')}}`
  } finally {
    seen.delete(value)
  }
}
