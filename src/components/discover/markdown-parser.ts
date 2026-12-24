// Dependency-free GFM subset parser for addon documentation.
// Scans never backtrack and only allowlisted HTML reaches the AST, so input stays linear and safe.

export type Align = 'left' | 'center' | 'right' | null

export interface TextNode { type: 'text'; value: string }
export interface EmphasisNode { type: 'strong' | 'em' | 'del'; children: InlineNode[] }
export interface CodeNode { type: 'code'; value: string }
export interface LinkNode { type: 'link'; href: string; title?: string; children: InlineNode[] }
export interface ImageNode { type: 'image'; src: string; alt: string; title?: string }
export interface BreakNode { type: 'break' }
export interface ElementNode { type: 'element'; tag: string; attrs: Record<string, string>; children: InlineNode[] }
export type InlineNode = TextNode | EmphasisNode | CodeNode | LinkNode | ImageNode | BreakNode | ElementNode

export interface ListItem { children: BlockNode[]; checked?: boolean }

export type BlockNode =
  | { type: 'heading'; level: number; children: InlineNode[] }
  | { type: 'paragraph'; children: InlineNode[] }
  | { type: 'code'; lang: string; value: string }
  | { type: 'blockquote'; children: BlockNode[] }
  | { type: 'list'; ordered: boolean; start: number; tight: boolean; items: ListItem[] }
  | { type: 'table'; align: Align[]; header: InlineNode[][]; rows: InlineNode[][][] }
  | { type: 'hr' }
  | { type: 'details'; attrs: Record<string, string>; summary: InlineNode[]; children: BlockNode[] }

interface DelimNode { type: 'delim'; char: string; count: number }
type WorkingNode = InlineNode | DelimNode | null

interface DelimEntry { char: string; count: number; index: number; canOpen: boolean; canClose: boolean }

const MAX_INLINE_DEPTH = 12
const MAX_EMPHASIS_SPAN = 1000
const MAX_URL_LENGTH = 8192
const MAX_DESTINATION_LENGTH = MAX_URL_LENGTH + 256
const MAX_TAG_LENGTH = 4096

// Character classes (numeric, so hot loops never allocate)

function isSpaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12
}

function isPunctCode(code: number): boolean {
  return (code >= 33 && code <= 47) || (code >= 58 && code <= 64) || (code >= 91 && code <= 96) || (code >= 123 && code <= 126)
}

// Entities

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', colon: ':', tab: '\t',
  newline: '\n', sol: '/', bsol: '\\', lpar: '(', rpar: ')', num: '#', excl: '!', period: '.',
  comma: ',', semi: ';', equals: '=', quest: '?', commat: '@', dollar: '$', plus: '+', percnt: '%',
  ast: '*', lowbar: '_', grave: '`', Hat: '^', lbrace: '{', rbrace: '}', verbar: '|', tilde: '~',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', hellip: '\u2026', mdash: '\u2014', ndash: '\u2013',
  laquo: '\u00ab', raquo: '\u00bb', times: '\u00d7', check: '\u2713', star: '\u2606', starf: '\u2605',
}

function codePointToString(cp: number): string | null {
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return null
  if (cp >= 0xd800 && cp <= 0xdfff) return '\ufffd'
  return String.fromCodePoint(cp)
}

export function decodeEntities(input: string): string {
  if (!input.includes('&')) return input
  let out = ''
  let i = 0
  while (i < input.length) {
    const amp = input.indexOf('&', i)
    if (amp < 0) { out += input.slice(i); break }
    out += input.slice(i, amp)
    const semi = input.indexOf(';', amp + 1)
    if (semi < 0 || semi - amp > 32) { out += '&'; i = amp + 1; continue }
    const body = input.slice(amp + 1, semi)
    let decoded: string | null = null
    if (/^#\d{1,7}$/.test(body)) decoded = codePointToString(parseInt(body.slice(1), 10))
    else if (/^#[xX][0-9a-fA-F]{1,6}$/.test(body)) decoded = codePointToString(parseInt(body.slice(2), 16))
    else if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body)) decoded = NAMED_ENTITIES[body]
    if (decoded === null) { out += '&'; i = amp + 1; continue }
    out += decoded
    i = semi + 1
  }
  return out
}

// URL sanitising: allowlist first, never a blocklist

// Control, zero-width and whitespace characters are how "java\tscript:" slips past a naive check.
// eslint-disable-next-line no-control-regex
const UNSAFE_URL_CHARS = /[\u0000-\u0020\u007f-\u00a0\u1680\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff]/g

export function sanitizeUrl(raw: string, kind: 'link' | 'image'): string | null {
  if (!raw) return null
  const decoded = decodeEntities(raw).replace(UNSAFE_URL_CHARS, '')
  if (!decoded || decoded.length > MAX_URL_LENGTH) return null
  // Backslashes are treated as slashes by the URL parser, so these all become protocol-relative.
  if (/^[\\/]{2}/.test(decoded) || decoded.startsWith('\\') || decoded.startsWith('/\\')) return null
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(decoded)
  if (scheme) {
    const name = scheme[1].toLowerCase()
    if (name === 'http' || name === 'https') return decoded
    if (kind === 'link' && name === 'mailto') return decoded
    return null
  }
  return decoded
}

// HTML tags

interface RawTag { name: string; closing: boolean; selfClosing: boolean; attrs: Record<string, string>; end: number }

const VOID_TAGS = new Set(['br', 'hr', 'img', 'source', 'input', 'wbr', 'col'])
const CONTAINER_TAGS = new Set(['a', 'sup', 'sub', 'kbd', 'b', 'strong', 'i', 'em', 'picture', 'details', 'summary'])
const DANGEROUS_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'template', 'noscript',
  'textarea', 'title', 'xmp', 'plaintext', 'noembed', 'noframes', 'frameset', 'applet',
  'base', 'link', 'meta',
])

function scanTag(src: string, start: number): RawTag | null {
  const n = src.length
  let i = start + 1
  let closing = false
  if (src[i] === '/') { closing = true; i++ }
  const nameStart = i
  while (i < n) {
    const c = src[i]
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '-') i++
    else break
  }
  if (i === nameStart) return null
  const name = src.slice(nameStart, i).toLowerCase()
  if (!(name.charCodeAt(0) >= 97 && name.charCodeAt(0) <= 122)) return null
  if (i - start > MAX_TAG_LENGTH) return null
  const attrs: Record<string, string> = {}
  const selfClosing = false
  while (i < n) {
    const c = src[i]
    if (c === '>') return { name, closing, selfClosing, attrs, end: i + 1 }
    if (c === '/' && src[i + 1] === '>') return { name, closing, selfClosing: true, attrs, end: i + 2 }
    if (isSpaceCode(src.charCodeAt(i))) { i++; continue }
    if (c === '<') return null
    const attrStart = i
    while (i < n) {
      const ch = src[i]
      if (isSpaceCode(src.charCodeAt(i)) || ch === '=' || ch === '>' || ch === '/' || ch === '<') break
      i++
    }
    if (i === attrStart) { i++; continue }
    const attrName = src.slice(attrStart, i).toLowerCase()
    while (i < n && isSpaceCode(src.charCodeAt(i))) i++
    let value = ''
    if (src[i] === '=') {
      i++
      while (i < n && isSpaceCode(src.charCodeAt(i))) i++
      const quote = src[i]
      if (quote === '"' || quote === "'") {
        i++
        const valueStart = i
        while (i < n && src[i] !== quote) i++
        if (i >= n) return null
        value = src.slice(valueStart, i)
        i++
      } else {
        const valueStart = i
        while (i < n && !isSpaceCode(src.charCodeAt(i)) && src[i] !== '>') i++
        value = src.slice(valueStart, i)
      }
    }
    if (!Object.prototype.hasOwnProperty.call(attrs, attrName)) attrs[attrName] = value
    if (i - start > MAX_TAG_LENGTH) return null
  }
  return null
}

function findClosingTag(lower: string, tag: string, from: number, cache: Map<string, number>): number {
  const failedFrom = cache.get(tag)
  if (failedFrom !== undefined && from >= failedFrom) return -1
  const needle = `</${tag}`
  let idx = from
  for (;;) {
    const found = lower.indexOf(needle, idx)
    if (found < 0) { cache.set(tag, from); return -1 }
    const after = lower.charCodeAt(found + needle.length)
    if (Number.isNaN(after) || after === 62 || after === 47 || isSpaceCode(after)) return found
    idx = found + needle.length
  }
}

function sanitizeAttrs(tag: string, attrs: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  if (tag === 'a') {
    if (attrs.href !== undefined) {
      const href = sanitizeUrl(attrs.href, 'link')
      if (href) out.href = href
    }
    if (attrs.title) out.title = decodeEntities(attrs.title)
  } else if (tag === 'img') {
    if (attrs.src !== undefined) {
      const src = sanitizeUrl(attrs.src, 'image')
      if (src) out.src = src
    }
    if (attrs.alt) out.alt = decodeEntities(attrs.alt)
    if (attrs.title) out.title = decodeEntities(attrs.title)
    for (const dim of ['width', 'height']) {
      if (attrs[dim] && /^\d{1,5}$/.test(attrs[dim])) out[dim] = attrs[dim]
    }
  } else if (tag === 'source') {
    if (attrs.srcset) {
      const candidates: string[] = []
      for (const part of attrs.srcset.split(',')) {
        const bits = part.trim().split(/\s+/)
        const url = bits.shift() ?? ''
        const safe = sanitizeUrl(url, 'image')
        if (!safe) continue
        const descriptor = bits.find((b) => /^\d+(\.\d+)?[wx]$/.test(b))
        candidates.push(descriptor ? `${safe} ${descriptor}` : safe)
      }
      if (candidates.length > 0) out.srcset = candidates.join(', ')
    }
    if (attrs.media) out.media = attrs.media.slice(0, 200)
    if (attrs.type) out.type = attrs.type.slice(0, 100)
  } else if (tag === 'details') {
    if (Object.prototype.hasOwnProperty.call(attrs, 'open')) out.open = ''
  }
  return out
}

// Inline parsing

function findBacktickRun(src: string, from: number, len: number): number {
  let i = from
  while (i < src.length) {
    const found = src.indexOf('`', i)
    if (found < 0) return -1
    let run = 1
    while (src[found + run] === '`') run++
    if (run === len) return found
    i = found + run
  }
  return -1
}

function matchBrackets(src: string): Int32Array {
  const pairs = new Int32Array(src.length).fill(-1)
  const stack: number[] = []
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (c === '\\') { i += 2; continue }
    if (c === '`') {
      let run = 1
      while (src[i + run] === '`') run++
      const close = findBacktickRun(src, i + run, run)
      i = close >= 0 ? close + run : i + run
      continue
    }
    if (c === '[') stack.push(i)
    else if (c === ']' && stack.length > 0) pairs[stack.pop() as number] = i
    i++
  }
  return pairs
}

function unescapeMarkdown(value: string): string {
  return value.replace(/\\([!-/:-@[-`{-~])/g, '$1')
}

// Matching parens (escapes only) mirror the raw destination scan, so a balanced
// group can be skipped in one step instead of rescanned by every later opener.
function matchParens(src: string): Int32Array {
  const match = new Int32Array(src.length).fill(-1)
  const stack: number[] = []
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    if (c === '\\') { i++; continue }
    if (c === '(') stack.push(i)
    else if (c === ')' && stack.length > 0) match[stack.pop() as number] = i
  }
  return match
}

function nextUnescapedWhitespace(src: string): Int32Array {
  const n = src.length
  const escaped = new Uint8Array(n)
  let run = 0
  for (let i = 0; i < n; i++) {
    if (src[i] === '\\') { run++; continue }
    escaped[i] = run & 1
    run = 0
  }
  const next = new Int32Array(n + 1)
  next[n] = n
  let upcoming = n
  for (let i = n - 1; i >= 0; i--) {
    if (isSpaceCode(src.charCodeAt(i)) && !escaped[i]) upcoming = i
    next[i] = upcoming
  }
  return next
}

interface DestinationScan { parens: Int32Array; nextWs: Int32Array; memo: Int32Array }

function createDestinationScan(src: string): DestinationScan {
  const memo = new Int32Array(src.length + 1).fill(-2)
  memo[src.length] = -1
  return { parens: matchParens(src), nextWs: nextUnescapedWhitespace(src), memo }
}

// Where a raw URL starting at `start` ends (whitespace or unmatched ')'), or -1.
// Results are memoised per position, so every scan shares work: O(n) overall.
function scanUrlEnd(src: string, scan: DestinationScan, start: number): number {
  const n = src.length
  const { parens, nextWs, memo } = scan
  const path: number[] = []
  let x = start
  let result = -2
  while (x < n && memo[x] === -2) {
    path.push(x)
    const ch = src[x]
    if (ch === '\\') { x += x + 1 < n ? 2 : 1; continue }
    if (isSpaceCode(src.charCodeAt(x)) || ch === ')') { result = x; break }
    if (ch === '(') {
      const match = parens[x]
      const ws = nextWs[x + 1]
      if (match < 0) { result = ws < n ? ws : -1; break }
      if (ws <= match) { result = ws; break }
      x = match + 1
      continue
    }
    x++
  }
  if (result === -2) result = x >= n ? -1 : memo[x]
  for (const p of path) memo[p] = result
  return result
}

interface Destination { url: string; title?: string; end: number }

function parseDestination(src: string, start: number, lastCloseParen: number, getScan: () => DestinationScan): Destination | null {
  const n = src.length
  if (start > lastCloseParen) return null
  // Every successful destination ends at a ')' at or before lastCloseParen, so the
  // scan can never need to read past it; the length cap keeps each attempt bounded.
  const limit = Math.min(n, start + MAX_DESTINATION_LENGTH, lastCloseParen + 1)
  let i = start
  while (i < limit && isSpaceCode(src.charCodeAt(i))) i++
  let url = ''
  if (src[i] === '<') {
    // Angle destinations cannot contain '<' or a newline, so stop at the first one.
    // Searching the whole tail for '>' here would be quadratic on repeated openers.
    let close = -1
    for (let k = i + 1; k < limit; k++) {
      const ch = src.charCodeAt(k)
      if (ch === 62) { close = k; break }
      if (ch === 60 || ch === 10 || ch === 13) break
    }
    if (close < 0) return null
    url = src.slice(i + 1, close)
    i = close + 1
  } else {
    const stop = scanUrlEnd(src, getScan(), i)
    if (stop < 0 || stop >= limit) return null
    url = src.slice(i, stop)
    i = stop
  }
  const beforeSpace = i
  while (i < limit && isSpaceCode(src.charCodeAt(i))) i++
  let title: string | undefined
  const quote = src[i]
  if (i > beforeSpace && (quote === '"' || quote === "'" || quote === '(')) {
    const closeChar = quote === '(' ? ')' : quote
    const close = src.indexOf(closeChar, i + 1)
    if (close < 0 || close >= limit) return null
    title = decodeEntities(src.slice(i + 1, close))
    i = close + 1
    while (i < limit && isSpaceCode(src.charCodeAt(i))) i++
  }
  if (src[i] !== ')') return null
  return { url: unescapeMarkdown(url), title, end: i + 1 }
}

function plainText(nodes: InlineNode[]): string {
  let out = ''
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
      case 'code':
        out += node.value
        break
      case 'break':
        out += ' '
        break
      case 'image':
        out += node.alt
        break
      default:
        out += plainText(node.children)
    }
  }
  return out
}

function matchBareUrl(src: string, start: number): { href: string; text: string; end: number } | null {
  const head = src.slice(start, start + 8)
  let prefix = ''
  if (/^https?:\/\//i.test(head)) prefix = head.slice(0, head.indexOf('/') + 3)
  else if (head.toLowerCase().startsWith('www.')) prefix = 'www.'
  else return null
  const n = src.length
  let end = start + prefix.length
  while (end < n && !isSpaceCode(src.charCodeAt(end)) && src[end] !== '<') end++
  let opens = 0
  let closes = 0
  for (let k = start; k < end; k++) {
    if (src[k] === '(') opens++
    else if (src[k] === ')') closes++
  }
  while (end > start + prefix.length) {
    const ch = src[end - 1]
    if (ch === ')' && closes > opens) { end--; closes--; continue }
    if ('.,;:!?\'"'.includes(ch)) { end--; continue }
    break
  }
  if (end <= start + prefix.length) return null
  const text = src.slice(start, end)
  return { href: prefix === 'www.' ? `https://${text}` : text, text, end }
}

function finalizeInline(nodes: WorkingNode[]): InlineNode[] {
  const out: InlineNode[] = []
  for (const node of nodes) {
    if (node === null) continue
    if (node.type === 'delim') {
      if (node.count <= 0) continue
      const value = node.char.repeat(node.count)
      const last = out[out.length - 1]
      if (last && last.type === 'text') last.value += value
      else out.push({ type: 'text', value })
      continue
    }
    if (node.type === 'text') {
      const last = out[out.length - 1]
      if (last && last.type === 'text') { last.value += node.value; continue }
    }
    out.push(node)
  }
  return out
}

export function parseInline(source: string, depth = 0, allowLinks = true): InlineNode[] {
  const src = source.replace(/\r\n?/g, '\n')
  if (!src) return []
  const n = src.length
  const lower = src.toLowerCase()
  const closingFailures = new Map<string, number>()
  const bracketPairs = matchBrackets(src)
  const lastCloseParen = src.lastIndexOf(')')
  let destinationScan: DestinationScan | null = null
  const getDestinationScan = (): DestinationScan => (destinationScan ??= createDestinationScan(src))
  const out: WorkingNode[] = []
  const stacks: Record<string, DelimEntry[]> = { '*': [], '_': [], '~': [] }
  let textStart = 0
  let i = 0
  let cachedGt = -2

  const nextGt = (from: number): number => {
    if (cachedGt === -2 || (cachedGt >= 0 && cachedGt < from)) cachedGt = src.indexOf('>', from)
    return cachedGt
  }

  const flush = (end: number): void => {
    if (end > textStart) out.push({ type: 'text', value: decodeEntities(src.slice(textStart, end)) })
  }

  const pushNode = (node: InlineNode): void => {
    out.push(node)
  }

  const tryMatch = (entry: DelimEntry): void => {
    const stack = stacks[entry.char]
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      const opener = out[top.index]
      // A null slot, or a slot another wrap already replaced, means this opener is stale.
      if (!opener || opener.type !== 'delim' || opener.char !== entry.char || top.index > entry.index) { stack.pop(); continue }
      // Adjacent delimiters have nothing between them: an empty emphasis is not a
      // match, and wrapping would overwrite the closer slot later matches read.
      if (entry.index - top.index < 2) { stack.pop(); continue }
      if ((entry.char === '*' || entry.char === '_') && (top.canClose || entry.canOpen)
        && (top.count + entry.count) % 3 === 0 && !(top.count % 3 === 0 && entry.count % 3 === 0)) {
        stack.pop()
        continue
      }
      if (entry.index - top.index > MAX_EMPHASIS_SPAN) { stack.pop(); continue }
      const use = entry.char === '~' ? Math.min(2, top.count, entry.count) : top.count >= 2 && entry.count >= 2 ? 2 : 1
      top.count -= use
      entry.count -= use
      const openerToken = opener
      const closerToken = out[entry.index]
      if (!closerToken || closerToken.type !== 'delim' || closerToken.char !== entry.char) return
      openerToken.count -= use
      closerToken.count -= use
      const inner = finalizeInline(out.slice(top.index + 1, entry.index))
      const wrapped: InlineNode = entry.char === '~'
        ? { type: 'del', children: inner }
        : use === 2 ? { type: 'strong', children: inner } : { type: 'em', children: inner }
      out[top.index + 1] = wrapped
      for (let k = top.index + 2; k < entry.index; k++) out[k] = null
      if (top.count <= 0) stack.pop()
      // A triple run leaves one delimiter of each kind, so keep wrapping the same
      // opener until one side is exhausted (***x*** -> <em><strong>x</strong></em>).
      if (top.count > 0 && entry.count > 0) continue
      return
    }
  }

  while (i < n) {
    const c = src[i]

    if (c === '\\') {
      const next = src[i + 1]
      if (next === '\n') {
        flush(i)
        pushNode({ type: 'break' })
        i += 2
        textStart = i
        continue
      }
      if (next !== undefined && isPunctCode(src.charCodeAt(i + 1))) {
        flush(i)
        pushNode({ type: 'text', value: next })
        i += 2
        textStart = i
        continue
      }
      i++
      continue
    }

    if (c === '\n') {
      let end = i
      while (end > textStart && src[end - 1] === ' ') end--
      const hard = i - end >= 2
      flush(end)
      pushNode(hard ? { type: 'break' } : { type: 'text', value: ' ' })
      i++
      textStart = i
      continue
    }

    if (c === '`') {
      let run = 1
      while (src[i + run] === '`') run++
      const close = findBacktickRun(src, i + run, run)
      if (close >= 0) {
        flush(i)
        let value = src.slice(i + run, close).replace(/\n/g, ' ')
        if (value.length > 2 && value.startsWith(' ') && value.endsWith(' ') && value.trim() !== '') value = value.slice(1, -1)
        pushNode({ type: 'code', value })
        i = close + run
        textStart = i
        continue
      }
      i += run
      continue
    }

    if (c === '!' && src[i + 1] === '[') {
      const bracket = i + 1
      const close = bracketPairs[bracket]
      if (close >= 0 && src[close + 1] === '(') {
        const dest = parseDestination(src, close + 2, lastCloseParen, getDestinationScan)
        if (dest) {
          flush(i)
          const children = depth < MAX_INLINE_DEPTH
            ? parseInline(src.slice(bracket + 1, close), depth + 1, false)
            : [{ type: 'text' as const, value: src.slice(bracket + 1, close) }]
          const safe = sanitizeUrl(dest.url, 'image')
          if (safe) pushNode({ type: 'image', src: safe, alt: plainText(children), title: dest.title })
          else pushNode({ type: 'text', value: src.slice(i, dest.end) })
          i = dest.end
          textStart = i
          continue
        }
      }
    }

    if (c === '[' && allowLinks) {
      const close = bracketPairs[i]
      if (close >= 0 && src[close + 1] === '(') {
        const dest = parseDestination(src, close + 2, lastCloseParen, getDestinationScan)
        if (dest) {
          flush(i)
          const children = depth < MAX_INLINE_DEPTH
            ? parseInline(src.slice(i + 1, close), depth + 1, false)
            : [{ type: 'text' as const, value: src.slice(i + 1, close) }]
          const href = sanitizeUrl(dest.url, 'link')
          if (href) pushNode({ type: 'link', href, title: dest.title, children })
          else pushNode({ type: 'text', value: src.slice(i, dest.end) })
          i = dest.end
          textStart = i
          continue
        }
      }
    }

    if (c === '<') {
      if (src.startsWith('<!--', i)) {
        // Comments are invisible in HTML output. An unclosed comment runs to EOF.
        const end = src.indexOf('-->', i + 4)
        flush(i)
        i = end < 0 ? n : end + 3
        textStart = i
        continue
      }
      const gt = nextGt(i + 1)
      // Autolinks are short and cannot contain '<'; never slice or test an
      // unbounded span between this '<' and a far-away '>'.
      const inner = gt > i && gt - i <= MAX_TAG_LENGTH ? src.slice(i + 1, gt) : ''
      const auto = inner && !/[\s<]/.test(inner)
        ? /^https?:\/\//i.test(inner)
          ? { href: inner, text: inner }
          : /^mailto:/i.test(inner)
            ? { href: inner, text: inner.slice(7) }
            : /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(inner)
              ? { href: `mailto:${inner}`, text: inner }
              : null
        : null
      if (auto) {
        const href = sanitizeUrl(auto.href, 'link')
        flush(i)
        if (href) pushNode({ type: 'link', href, children: [{ type: 'text', value: auto.text }] })
        else pushNode({ type: 'text', value: src.slice(i, gt + 1) })
        i = gt + 1
        textStart = i
        continue
      }
      const tag = gt >= 0 ? scanTag(src, i) : null
      if (tag) {
        if (tag.closing) {
          flush(i)
          i = tag.end
          textStart = i
          continue
        }
        if (VOID_TAGS.has(tag.name)) {
          flush(i)
          const attrs = sanitizeAttrs(tag.name, tag.attrs)
          if (tag.name !== 'img' || attrs.src) pushNode({ type: 'element', tag: tag.name, attrs, children: [] })
          i = tag.end
          textStart = i
          continue
        }
        if (CONTAINER_TAGS.has(tag.name)) {
          const close = findClosingTag(lower, tag.name, tag.end, closingFailures)
          if (close >= 0) {
            const closeEnd = lower.indexOf('>', close)
            const innerEnd = close
            flush(i)
            const children = depth < MAX_INLINE_DEPTH
              ? parseInline(src.slice(tag.end, innerEnd), depth + 1, allowLinks && tag.name !== 'a')
              : [{ type: 'text' as const, value: src.slice(tag.end, innerEnd) }]
            pushNode({ type: 'element', tag: tag.name, attrs: sanitizeAttrs(tag.name, tag.attrs), children })
            i = closeEnd >= 0 ? closeEnd + 1 : n
            textStart = i
            continue
          }
          flush(i)
          i = tag.end
          textStart = i
          continue
        }
        if (DANGEROUS_TAGS.has(tag.name)) {
          const close = findClosingTag(lower, tag.name, tag.end, closingFailures)
          flush(i)
          if (close >= 0) {
            const closeEnd = lower.indexOf('>', close)
            i = closeEnd >= 0 ? closeEnd + 1 : n
          } else {
            i = n
          }
          textStart = i
          continue
        }
        flush(i)
        i = tag.end
        textStart = i
        continue
      }
    }

    if (c === '*' || c === '_' || c === '~') {
      let run = 1
      while (src[i + run] === c) run++
      const prevCode = i > 0 ? src.charCodeAt(i - 1) : 32
      const nextCode = i + run < n ? src.charCodeAt(i + run) : 32
      const prevSpace = isSpaceCode(prevCode)
      const nextSpace = isSpaceCode(nextCode)
      const prevPunct = isPunctCode(prevCode)
      const nextPunct = isPunctCode(nextCode)
      const leftFlanking = !nextSpace && (!nextPunct || prevSpace || prevPunct)
      const rightFlanking = !prevSpace && (!prevPunct || nextSpace || nextPunct)
      let canOpen = leftFlanking
      let canClose = rightFlanking
      if (c === '_') {
        canOpen = leftFlanking && (!rightFlanking || prevPunct)
        canClose = rightFlanking && (!leftFlanking || nextPunct)
      }
      flush(i)
      const index = out.length
      out.push({ type: 'delim', char: c, count: run })
      if (canClose) {
        const entry: DelimEntry = { char: c, count: run, index, canOpen, canClose }
        tryMatch(entry)
        if (entry.count > 0 && canOpen) stacks[c].push({ ...entry })
      } else if (canOpen) {
        stacks[c].push({ char: c, count: run, index, canOpen, canClose })
      }
      i += run
      textStart = i
      continue
    }

    if (allowLinks && (c === 'h' || c === 'w')
      && (i === 0 || isSpaceCode(src.charCodeAt(i - 1)) || isPunctCode(src.charCodeAt(i - 1)))) {
      const bare = matchBareUrl(src, i)
      if (bare) {
        const href = sanitizeUrl(bare.href, 'link')
        flush(i)
        if (href) pushNode({ type: 'link', href, children: [{ type: 'text', value: bare.text }] })
        else pushNode({ type: 'text', value: bare.text })
        i = bare.end
        textStart = i
        continue
      }
    }

    i++
  }

  flush(n)
  return finalizeInline(out)
}

// Block parsing

function isBlank(line: string): boolean {
  return line.trim().length === 0
}

function leadingSpaces(line: string): number {
  let cols = 0
  for (let i = 0; i < line.length; i++) {
    if (line[i] === ' ') cols++
    else if (line[i] === '\t') cols += 4
    else break
  }
  return cols
}

function stripIndent(line: string, count: number): string {
  let cols = 0
  let i = 0
  while (i < line.length && cols < count) {
    if (line[i] === ' ') cols++
    else if (line[i] === '\t') cols += 4
    else break
    i++
  }
  return line.slice(i)
}

function matchFence(line: string): { char: string; length: number; info: string } | null {
  let i = 0
  while (i < line.length && line[i] === ' ') i++
  if (i > 3) return null
  const c = line[i]
  if (c !== '`' && c !== '~') return null
  let length = 0
  while (line[i + length] === c) length++
  if (length < 3) return null
  const info = line.slice(i + length).trim()
  if (c === '`' && info.includes('`')) return null
  return { char: c, length, info }
}

function isFenceClose(line: string, char: string, length: number): boolean {
  let i = 0
  while (i < line.length && line[i] === ' ') i++
  if (i > 3) return false
  let run = 0
  while (line[i + run] === char) run++
  if (run < length) return false
  return line.slice(i + run).trim() === ''
}

function matchAtx(line: string): { level: number; content: string } | null {
  let i = 0
  while (i < line.length && line[i] === ' ') i++
  if (i > 3) return null
  let level = 0
  while (line[i + level] === '#') level++
  if (level < 1 || level > 6) return null
  if (i + level < line.length && line[i + level] !== ' ' && line[i + level] !== '\t') return null
  let content = line.slice(i + level).trim()
  let end = content.length
  while (end > 0 && content[end - 1] === '#') end--
  if (end < content.length && (end === 0 || content[end - 1] === ' ' || content[end - 1] === '\t')) {
    content = content.slice(0, end).trimEnd()
  }
  return { level, content }
}

function isHr(line: string): boolean {
  let i = 0
  while (i < line.length && line[i] === ' ') i++
  if (i > 3) return false
  const marker = line[i]
  if (marker !== '*' && marker !== '-' && marker !== '_') return false
  let count = 0
  for (; i < line.length; i++) {
    const ch = line[i]
    if (ch === marker) { count++; continue }
    if (ch === ' ' || ch === '\t') continue
    return false
  }
  return count >= 3
}

function matchSetext(line: string): number {
  const trimmed = line.trim()
  if (!trimmed) return 0
  let allEquals = true
  let allDashes = true
  for (const ch of trimmed) {
    if (ch !== '=') allEquals = false
    if (ch !== '-') allDashes = false
  }
  if (allEquals) return 1
  if (allDashes) return 2
  return 0
}

interface Marker { indent: number; ordered: boolean; start: number; bullet: string; contentIndent: number; content: string }

function scanMarker(line: string): Marker | null {
  let i = 0
  while (i < line.length && line[i] === ' ') i++
  if (i > 3) return null
  const indent = i
  let ordered = false
  let start = 1
  let bullet = ''
  if (i < line.length && (line[i] === '-' || line[i] === '+' || line[i] === '*')) {
    bullet = line[i]
    i++
  } else {
    const numStart = i
    while (i < line.length && line[i] >= '0' && line[i] <= '9' && i - numStart < 9) i++
    if (i === numStart) return null
    const num = parseInt(line.slice(numStart, i), 10)
    if (i >= line.length || (line[i] !== '.' && line[i] !== ')')) return null
    bullet = line[i]
    ordered = true
    start = num
    i++
  }
  if (i < line.length && line[i] !== ' ' && line[i] !== '\t') return null
  const markerWidth = i - indent
  let spaces = 0
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) { spaces += line[i] === '\t' ? 4 : 1; i++ }
  const effective = spaces === 0 ? 1 : spaces > 4 ? 1 : spaces
  const content = (spaces > 4 ? ' '.repeat(spaces - 1) : '') + line.slice(i)
  return { indent, ordered, start, bullet, contentIndent: indent + markerWidth + effective, content }
}

function matchDetailsOpen(line: string): Record<string, string> | null {
  const trimmed = line.trim()
  if (!/^<details(\s|>)/i.test(trimmed)) return null
  const tag = scanTag(trimmed, 0)
  if (!tag || tag.closing || tag.name !== 'details' || tag.end !== trimmed.length) return null
  return tag.attrs
}

function startsBlock(line: string): boolean {
  if (isBlank(line)) return true
  if (matchFence(line)) return true
  if (matchAtx(line)) return true
  if (isHr(line)) return true
  if (/^ {0,3}>/.test(line)) return true
  if (scanMarker(line)) return true
  if (matchDetailsOpen(line)) return true
  return false
}

function splitTableRow(line: string): string[] {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
  const cells: string[] = []
  let current = ''
  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (c === '\\' && s[i + 1] === '|') { current += '\\|'; i += 2; continue }
    if (c === '|') { cells.push(current); current = ''; i++; continue }
    current += c
    i++
  }
  cells.push(current)
  return cells.map((cell) => cell.trim())
}

function cellAlign(cell: string): Align {
  const trimmed = cell.trim()
  const left = trimmed.startsWith(':')
  const right = trimmed.endsWith(':')
  if (left && right) return 'center'
  if (right) return 'right'
  if (left) return 'left'
  return null
}

function isDelimiterCell(cell: string): boolean {
  const trimmed = cell.trim()
  if (trimmed.length === 0) return false
  let i = 0
  if (trimmed[i] === ':') i++
  let dashes = 0
  while (trimmed[i] === '-') { dashes++; i++ }
  if (dashes === 0) return false
  if (trimmed[i] === ':') i++
  return i === trimmed.length
}

function parseBlocks(lines: string[], depth: number): BlockNode[] {
  const blocks: BlockNode[] = []
  const n = lines.length
  let i = 0
  while (i < n) {
    const line = lines[i]
    if (isBlank(line)) { i++; continue }

    const fence = matchFence(line)
    if (fence) {
      const body: string[] = []
      let j = i + 1
      while (j < n && !isFenceClose(lines[j], fence.char, fence.length)) { body.push(lines[j]); j++ }
      blocks.push({ type: 'code', lang: fence.info.split(/\s+/)[0] ?? '', value: body.join('\n') })
      i = j < n ? j + 1 : n
      continue
    }

    const atx = matchAtx(line)
    if (atx) {
      blocks.push({ type: 'heading', level: atx.level, children: parseInline(atx.content) })
      i++
      continue
    }

    if (isHr(line)) { blocks.push({ type: 'hr' }); i++; continue }

    if (/^ {0,3}>/.test(line)) {
      const quoted: string[] = []
      let j = i
      while (j < n) {
        const current = lines[j]
        if (/^ {0,3}>/.test(current)) {
          let k = current.indexOf('>') + 1
          if (current[k] === ' ') k++
          quoted.push(current.slice(k))
          j++
          continue
        }
        if (isBlank(current)) {
          let k = j
          while (k < n && isBlank(lines[k])) k++
          if (k < n && /^ {0,3}>/.test(lines[k])) {
            for (let b = j; b < k; b++) quoted.push('')
            j = k
            continue
          }
          break
        }
        if (!startsBlock(current)) { quoted.push(current); j++; continue }
        break
      }
      blocks.push({ type: 'blockquote', children: depth < MAX_INLINE_DEPTH ? parseBlocks(quoted, depth + 1) : [] })
      i = j
      continue
    }

    const detailsAttrs = matchDetailsOpen(line)
    if (detailsAttrs) {
      let nesting = 1
      let j = i + 1
      for (; j < n; j++) {
        const trimmed = lines[j].trim().toLowerCase()
        if (/^<details(\s|>)/.test(trimmed)) nesting++
        else if (trimmed.startsWith('</details')) {
          nesting--
          if (nesting === 0) break
        }
      }
      const inner = lines.slice(i + 1, j)
      let summary = ''
      let summaryStart = -1
      let summaryEnd = -1
      for (let k = 0; k < inner.length; k++) {
        if (inner[k].trim().toLowerCase().startsWith('<summary')) { summaryStart = k; break }
      }
      if (summaryStart >= 0) {
        const collected: string[] = []
        for (let k = summaryStart; k < inner.length; k++) {
          const open = inner[k].indexOf('<summary')
          const text = open >= 0 ? inner[k].slice(inner[k].indexOf('>', open) + 1) : inner[k]
          const close = text.toLowerCase().indexOf('</summary')
          if (close >= 0) {
            collected.push(text.slice(0, close))
            summaryEnd = k
            break
          }
          collected.push(text)
        }
        summary = collected.join(' ').trim()
      }
      const rest = inner.slice()
      if (summaryStart >= 0 && summaryEnd >= summaryStart) {
        for (let k = summaryStart; k <= summaryEnd; k++) rest[k] = ''
      }
      blocks.push({
        type: 'details',
        attrs: sanitizeAttrs('details', detailsAttrs),
        summary: summary ? parseInline(summary) : [],
        children: depth < MAX_INLINE_DEPTH ? parseBlocks(rest, depth + 1) : [],
      })
      i = j < n ? j + 1 : n
      continue
    }

    if (i + 1 < n && line.includes('|')) {
      const header = splitTableRow(line)
      const delimiter = splitTableRow(lines[i + 1])
      if (header.length > 0 && delimiter.length === header.length && delimiter.every(isDelimiterCell)) {
        const align = delimiter.map(cellAlign)
        const rows: InlineNode[][][] = []
        let j = i + 2
        while (j < n && !isBlank(lines[j]) && lines[j].includes('|')) {
          const cells = splitTableRow(lines[j])
          if (cells.length === 1 && cells[0] === '') break
          rows.push(align.map((_, k) => parseInline((cells[k] ?? '').trim())))
          j++
        }
        blocks.push({ type: 'table', align, header: header.map((cell) => parseInline(cell)), rows })
        i = j
        continue
      }
    }

    if (scanMarker(line)) {
      const first = scanMarker(line) as Marker
      const items: ListItem[] = []
      let tight = true
      let j = i
      while (j < n) {
        const marker = scanMarker(lines[j])
        if (!marker || marker.ordered !== first.ordered || marker.indent !== first.indent || marker.bullet !== first.bullet) break
        let firstContent = marker.content
        let checked: boolean | undefined
        const task = /^\[([ xX])\]\s+/.exec(firstContent)
        if (task) {
          checked = task[1].toLowerCase() === 'x'
          firstContent = firstContent.slice(task[0].length)
        }
        const itemLines: string[] = [firstContent]
        j++
        let loose = false
        while (j < n) {
          const current = lines[j]
          if (isBlank(current)) {
            let k = j
            while (k < n && isBlank(lines[k])) k++
            if (k >= n) { j = k; break }
            const nextMarker = scanMarker(lines[k])
            if (nextMarker && nextMarker.indent === first.indent && nextMarker.ordered === first.ordered && nextMarker.bullet === first.bullet) {
              loose = true
              j = k
              break
            }
            if (leadingSpaces(lines[k]) >= marker.contentIndent) {
              for (let b = j; b < k; b++) itemLines.push('')
              loose = true
              j = k
              continue
            }
            j = k
            break
          }
          const indent = leadingSpaces(current)
          if (indent >= marker.contentIndent) {
            itemLines.push(stripIndent(current, marker.contentIndent))
            j++
            continue
          }
          const nextMarker = scanMarker(current)
          if (nextMarker && nextMarker.indent === first.indent) break
          if (!startsBlock(current) && itemLines.length > 0 && itemLines[itemLines.length - 1] !== '') {
            itemLines.push(current.trimStart())
            j++
            continue
          }
          break
        }
        while (itemLines.length > 0 && itemLines[itemLines.length - 1] === '') itemLines.pop()
        if (loose || itemLines.includes('')) tight = false
        items.push({ children: depth < MAX_INLINE_DEPTH ? parseBlocks(itemLines, depth + 1) : [], checked })
      }
      blocks.push({ type: 'list', ordered: first.ordered, start: first.start, tight, items })
      i = j
      continue
    }

    if (leadingSpaces(line) >= 4) {
      const codeLines: string[] = []
      let j = i
      while (j < n && (isBlank(lines[j]) || leadingSpaces(lines[j]) >= 4)) {
        codeLines.push(stripIndent(lines[j], 4))
        j++
      }
      while (codeLines.length > 0 && codeLines[codeLines.length - 1] === '') codeLines.pop()
      blocks.push({ type: 'code', lang: '', value: codeLines.join('\n') })
      i = j
      continue
    }

    const paragraph: string[] = [line]
    let j = i + 1
    while (j < n && !isBlank(lines[j])) {
      if (matchSetext(lines[j])) break
      if (startsBlock(lines[j])) break
      paragraph.push(lines[j])
      j++
    }
    if (j < n && matchSetext(lines[j]) && paragraph.length > 0) {
      const level = matchSetext(lines[j])
      blocks.push({ type: 'heading', level, children: parseInline(paragraph.join('\n')) })
      i = j + 1
      continue
    }
    // A paragraph that is only an HTML comment renders to nothing; drop it rather
    // than emitting an empty <p></p>.
    const children = parseInline(paragraph.join('\n'))
    if (children.length > 0) blocks.push({ type: 'paragraph', children })
    i = j
  }
  return blocks
}

export function parseMarkdown(source: string): BlockNode[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  return parseBlocks(lines, 0)
}
