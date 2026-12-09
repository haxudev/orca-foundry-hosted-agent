export type WireJson = null | boolean | number | string | WireJson[] | { [key: string]: WireJson }

export const STATUS_TOOLTIP_MAX = 256

/**
 * Convert a value to strict JSON for the Orca host bridge: object properties holding
 * `undefined` are omitted (JSON.stringify semantics) and anything that cannot be
 * represented (NaN/Infinity, bigint, functions, symbols, cycles) throws with the offending
 * path instead of being silently coerced.
 */
export function toWireJson<T = WireJson>(value: unknown, path = '$', seen: Set<object> = new Set()): T {
  return convert(value, path, seen, false) as T
}

function convert(value: unknown, path: string, seen: Set<object>, inArray: boolean): WireJson | undefined {
  if (value === null) return null
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError(`Non-JSON number at ${path}`)
      return value
    case 'undefined':
      return inArray ? null : undefined
    case 'object':
      break
    default:
      throw new TypeError(`Non-JSON ${typeof value} at ${path}`)
  }
  const obj = value as object
  if (seen.has(obj)) throw new TypeError(`Circular reference at ${path}`)
  seen.add(obj)
  try {
    if (Array.isArray(obj)) {
      return obj.map((item, i) => convert(item, `${path}[${i}]`, seen, true) ?? null)
    }
    const proto = Object.getPrototypeOf(obj)
    if (proto !== Object.prototype && proto !== null) {
      if (obj instanceof Date) return obj.toISOString()
      throw new TypeError(`Non-plain object at ${path}`)
    }
    const out: { [key: string]: WireJson } = {}
    for (const [key, item] of Object.entries(obj)) {
      const converted = convert(item, `${path}.${key}`, seen, false)
      if (converted !== undefined) out[key] = converted
    }
    return out
  } finally {
    seen.delete(obj)
  }
}

export function clampText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  // Cut on UTF-16 units but never leave a dangling high surrogate.
  let cut = flat.slice(0, max - 1)
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1)
  return `${cut}…`
}
