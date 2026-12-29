// Client trace sink. Records structured entries into an in-memory ring buffer (always, so a
// devtools `aiomanTrace.dump()` works regardless of flags or a fetch-wrapping extension) and,
// when localStorage.aiomanTrace==='1', also batch-POSTs them to /api/debug/trace for the file log.
// console.* is stripped by esbuild (drop:['console']) even in dev, so dump() returns a string
// the user copies with `copy(aiomanTrace.dump())` instead of streaming to the console.

type TraceData = Record<string, unknown>

interface TraceEntry extends TraceData {
  // Epoch ms on the hot path; ISO formatting is deferred to read time (dump/flush).
  t: number
  scope: string
  event: string
}

const RING_MAX = 300
const ring: TraceEntry[] = new Array(RING_MAX)
let head = 0
let size = 0

try {
  if (typeof localStorage !== 'undefined' && localStorage.getItem('aiomTrace') === '1') {
    localStorage.setItem('aiomanTrace', '1')
    localStorage.removeItem('aiomTrace')
  }
} catch {}

const isOn = (): boolean => {
  try {
    return localStorage.getItem('aiomanTrace') === '1'
  } catch {
    return false
  }
}

let buffer: TraceEntry[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null

// Ship via sendBeacon/XHR, not fetch: a fetch-wrapping browser extension (injectScriptAdjust)
// was aborting the POST. sendBeacon and XHR bypass the window.fetch wrapper entirely.
const send = (entries: TraceEntry[]) => {
  const json = JSON.stringify({ entries })
  try {
    if (navigator.sendBeacon && navigator.sendBeacon('/api/debug/trace', new Blob([json], { type: 'application/json' }))) return
  } catch {}
  try {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/debug/trace', true)
    xhr.setRequestHeader('Content-Type', 'application/json')
    xhr.send(json)
  } catch {}
}

const flush = () => {
  flushTimer = null
  if (buffer.length === 0) return
  const entries = buffer
  buffer = []
  send(entries.map(entry => redactEntry(entry)))
}

const URL_IN_TEXT = /\b(?:https?|stremio):\/\/[^\s"'<>]+/gi
const SCHEMELESS_URL_IN_TEXT = /(?<![\w/@.])(?:(?:[a-z0-9-]+\.)+(?:[a-z]{2,}|\d{1,3})|localhost)(?::\d+)?\/[^\s"'<>]*/gi

const hostOf = (url: string): string => {
  try {
    return new URL(url.replace(/^stremio:/i, 'https:')).host || '[url]'
  } catch {
    return '[url]'
  }
}

// Addon URLs carry config and keys in their path and query: traces keep the host only.
// Keys are redacted like values; anything deeper than the limit or not plain data
// becomes a marker rather than passing through unredacted.
export function redactTraceValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.replace(URL_IN_TEXT, hostOf).replace(SCHEMELESS_URL_IN_TEXT, (m) => hostOf('https://' + m))
  if (value === null || typeof value !== 'object') return typeof value === 'function' || typeof value === 'symbol' ? '[unsupported]' : value
  if (depth > 8) return '[truncated]'
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : 'invalid'
  if (value instanceof Error) return { name: value.name, message: redactTraceValue(value.message) }
  if (Array.isArray(value)) return value.map(v => redactTraceValue(v, depth + 1))
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return '[unsupported]'
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [redactTraceValue(k) as string, redactTraceValue(v, depth + 1)]))
}

// Redaction runs only here (dump/flush reads), never on the trace() hot path.
function redactEntry(entry: TraceEntry): TraceEntry {
  const _d = typeof entry.t === 'number' ? new Date(entry.t) : null
  const t = _d && Number.isFinite(_d.getTime()) ? _d.toISOString() : (typeof entry.t === 'number' ? 'invalid' : entry.t)
  return redactTraceValue({ ...entry, t }) as TraceEntry
}

export function trace(scope: string, event: string, data: TraceData = {}) {
  // Ring entries stay shallow/unredacted so dump() works in prod with no hot-path cost;
  // shipping is still opt-in (DEV or aiomanTrace=1) and flushes redact at send time.
  const entry: TraceEntry = { t: Date.now(), scope, event, ...data }
  ring[(head + size) % RING_MAX] = entry
  if (size < RING_MAX) size++
  else head = (head + 1) % RING_MAX
  if (!import.meta.env?.DEV && !isOn()) return
  buffer.push(entry)
  if (buffer.length >= 15) {
    flush()
    return
  }
  if (!flushTimer) flushTimer = setTimeout(flush, 400)
}

export const briefAddons = (addons: Array<{ manifest?: { id?: string }; transportUrl?: string }> = []) =>
  (Array.isArray(addons) ? addons : []).map(a => ({
    id: a?.manifest?.id || '?',
    host: a?.transportUrl ? hostOf(a.transportUrl) : '',
  }))

const formatEntry = (e: TraceEntry): string => {
  const { t, scope, event, ...rest } = redactEntry(e)
  const time = String(t).slice(11, 23)
  let body = ''
  try {
    body = JSON.stringify(rest)
  } catch {
    body = '[unserializable]'
  }
  return `${time} ${scope}/${event} ${body}`
}

const dumpTrace = (): string => {
  const entries: string[] = []
  for (let i = 0; i < size; i++) {
    entries.push(formatEntry(ring[(head + i) % RING_MAX]))
  }
  return entries.join('\n')
}

if (typeof window !== 'undefined') {
  (window as unknown as { aiomanTrace?: unknown }).aiomanTrace = {
    on: () => { try { localStorage.setItem('aiomanTrace', '1') } catch {} },
    off: () => { try { localStorage.removeItem('aiomanTrace') } catch {} },
    status: isOn,
    dump: dumpTrace,
    clear: () => { head = 0; size = 0 },
    count: () => size,
  }
  ;(window as unknown as { aiomTrace?: unknown }).aiomTrace = (window as unknown as { aiomanTrace?: unknown }).aiomanTrace
}
