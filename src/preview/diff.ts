import type { JsonSchema } from '../types.ts'
import type { Change, ChangePreview } from './types.ts'

export const CHANGE_MAX_CHARS = 1500
export const PREVIEW_MAX_CHARS = 6000
export const TEXT_MIN_CHARS = 200
/** beyond this many cells of the edit-script table, the middle is all removed then all added */
const LCS_MAX_CELLS = 1_000_000

export interface DiffResult {
  changes: Change[]
  fields: ChangePreview['summary']['fields']
  lines: ChangePreview['summary']['lines']
  cut: boolean
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const stable = (v: unknown): string => JSON.stringify(v, (_k, val) => {
  if (isObject(val)) return Object.fromEntries(Object.keys(val).sort().map(k => [k, val[k]]))
  return val
})

const isText = (a: unknown, b: unknown): a is string =>
  typeof a === 'string' && typeof b === 'string' &&
  (a.includes('\n') || b.includes('\n') || a.length > TEXT_MIN_CHARS || b.length > TEXT_MIN_CHARS)

/**
 * Longest common subsequence of two sequences of comparable keys. Returns the
 * kept pairs of indexes. The common prefix and suffix are trimmed first and the
 * table is bounded: beyond the bound the middle has no common part.
 */
function commonPairs (a: string[], b: string[]): [number, number][] {
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }
  const pairs: [number, number][] = []
  for (let i = 0; i < start; i++) pairs.push([i, i])
  const n = endA - start
  const m = endB - start
  if (n > 0 && m > 0 && (n + 1) * (m + 1) <= LCS_MAX_CELLS) {
    const w = m + 1
    const t = new Uint32Array((n + 1) * w)
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        t[i * w + j] = a[start + i] === b[start + j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1])
      }
    }
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) { pairs.push([start + i, start + j]); i++; j++ } else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) i++
      else j++
    }
  }
  for (let k = 0; k < a.length - endA; k++) pairs.push([endA + k, endB + k])
  return pairs
}

/** serialized-length cap of a list of values, keeping a head */
function capList (list: unknown[]): { list: unknown[], cut: boolean } {
  const out: unknown[] = []
  let size = 0
  for (const v of list) {
    const len = (JSON.stringify(v) ?? '').length + 1
    if (size + len > CHANGE_MAX_CHARS && out.length > 0) return { list: out, cut: true }
    if (len > CHANGE_MAX_CHARS) return { list: [capValue(v).value], cut: true }
    out.push(v)
    size += len
  }
  return { list: out, cut: false }
}

function capValue (v: unknown): { value: unknown, cut: boolean } {
  const s = JSON.stringify(v)
  if (s === undefined || s.length <= CHANGE_MAX_CHARS) return { value: v, cut: false }
  return { value: s.slice(0, CHANGE_MAX_CHARS), cut: true }
}

function textChange (path: string, a: string, b: string): { change: Change, added: number, removed: number, unchanged: number } {
  const la = a.split('\n')
  const lb = b.split('\n')
  const pairs = commonPairs(la, lb)
  const lines: { op: '+' | '-', text: string }[] = []
  let i = 0
  let j = 0
  let added = 0
  let removed = 0
  let size = 0
  let cut = false
  const push = (op: '+' | '-', text: string) => {
    const len = text.length + 12
    if (cut || (size + len > CHANGE_MAX_CHARS && lines.length > 0)) { cut = true; return }
    lines.push({ op, text: len > CHANGE_MAX_CHARS ? text.slice(0, CHANGE_MAX_CHARS) : text })
    if (len > CHANGE_MAX_CHARS) cut = true
    size += Math.min(len, CHANGE_MAX_CHARS)
  }
  for (const [pi, pj] of [...pairs, [la.length, lb.length] as [number, number]]) {
    while (i < pi) { removed++; push('-', la[i++]) }
    while (j < pj) { added++; push('+', lb[j++]) }
    i++
    j++
  }
  const unchanged = pairs.length
  return { change: { path, kind: 'text', lines, unchanged, ...(cut ? { cut: true as const } : {}) }, added, removed, unchanged }
}

interface Resolved { title?: string, readOnly?: boolean, props: Record<string, JsonSchema[]>, items: JsonSchema[] }

const MAX_DEPTH = 12

/**
 * What the diff needs of a schema (title, readOnly, properties, items), through
 * local $ref, allOf and the branches of oneOf / anyOf (their properties are merged).
 */
function resolve (schemas: JsonSchema[], root: JsonSchema | undefined): Resolved {
  const out: Resolved = { props: {}, items: [] }
  const visit = (s: unknown, depth: number) => {
    if (!isObject(s) || depth > MAX_DEPTH) return
    if (out.title === undefined && typeof s.title === 'string') out.title = s.title
    if (s.readOnly === true) out.readOnly = true
    if (typeof s.$ref === 'string' && s.$ref.startsWith('#/') && root) {
      let target: unknown = root
      for (const seg of s.$ref.slice(2).split('/')) target = isObject(target) ? target[seg.replaceAll('~1', '/').replaceAll('~0', '~')] : undefined
      visit(target, depth + 1)
    }
    if (isObject(s.properties)) {
      for (const [k, v] of Object.entries(s.properties)) if (isObject(v)) (out.props[k] ??= []).push(v)
    }
    if (isObject(s.items)) out.items.push(s.items)
    for (const key of ['allOf', 'oneOf', 'anyOf']) {
      const list = s[key]
      if (Array.isArray(list)) for (const b of list) visit(b, depth + 1)
    }
  }
  for (const s of schemas) visit(s, 0)
  return out
}

const subSchema = (r: Resolved, key: string, root: JsonSchema | undefined): Resolved | undefined =>
  r.props[key] ? resolve(r.props[key], root) : undefined

const itemSchema = (r: Resolved | undefined, root: JsonSchema | undefined): Resolved | undefined =>
  r && r.items.length ? resolve(r.items, root) : undefined

/** the value without its readOnly properties, at any depth */
function strip (v: unknown, r: Resolved | undefined, root: JsonSchema | undefined): unknown {
  if (!r) return v
  if (Array.isArray(v)) {
    const ir = itemSchema(r, root)
    return ir ? v.map(x => strip(x, ir, root)) : v
  }
  if (isObject(v)) {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) {
      const kr = subSchema(r, k, root)
      if (kr?.readOnly) continue
      out[k] = strip(x, kr, root)
    }
    return out
  }
  return v
}

/** a value without the readOnly fields of `schema` (a document's root schema), at any depth */
export const withoutReadOnly = (v: unknown, schema: JsonSchema | undefined): unknown =>
  schema ? strip(v, resolve([schema], schema), schema) : v

/** deep equality of two JSON values, whatever the order of their keys */
export const sameValue = (a: unknown, b: unknown): boolean => stable(a) === stable(b)

/**
 * two items of a same-place run are one edited item only when both are scalars,
 * or both objects with the same keys, of the same type, differing in at most one key
 */
const samePlace = (x: unknown, y: unknown) => {
  if (!isObject(x) || !isObject(y)) return typeof x !== 'object' && typeof y !== 'object'
  if (typeof x.type === 'string' && typeof y.type === 'string' && x.type !== y.type) return false
  const kx = Object.keys(x).sort()
  const ky = Object.keys(y).sort()
  if (kx.length !== ky.length || kx.some((k, i) => k !== ky[i])) return false
  return kx.filter(k => stable(x[k]) !== stable(y[k])).length <= 1
}

const escape = (key: string) => key.replaceAll('~', '~0').replaceAll('/', '~1')

/**
 * Walk two values and list what differs, bounded: each change is capped at
 * CHANGE_MAX_CHARS, the list at PREVIEW_MAX_CHARS (remaining changes dropped,
 * counts still cover everything).
 */
export function diffValues (before: unknown, after: unknown, schema?: JsonSchema): DiffResult {
  const all: Change[] = []
  const fields = { changed: 0, added: 0, removed: 0 }
  const lines = { added: 0, removed: 0, unchanged: 0 }
  let cut = false

  const emit = (c: Change) => { all.push(c) }
  const withTitle = (s: Resolved | undefined) => s?.title !== undefined ? { title: s.title } : {}

  const walk = (a: unknown, b: unknown, path: string, s: Resolved | undefined) => {
    if (isObject(a) && isObject(b)) {
      const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])]
      for (const k of keys) {
        const ks = s && subSchema(s, k, schema)
        if (ks?.readOnly) continue
        const p = `${path}/${escape(k)}`
        const inA = k in a && a[k] !== undefined
        const inB = k in b && b[k] !== undefined
        if (inA && inB) walk(a[k], b[k], p, ks)
        else if (inB) {
          fields.added++
          const c = capValue(strip(b[k], ks, schema))
          emit({ path: p, ...withTitle(ks), kind: 'value', after: c.value, ...(c.cut ? { cut: true as const } : {}) })
        } else if (inA) {
          fields.removed++
          const c = capValue(strip(a[k], ks, schema))
          emit({ path: p, ...withTitle(ks), kind: 'value', before: c.value, ...(c.cut ? { cut: true as const } : {}) })
        }
      }
      return
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      const ir = itemSchema(s, schema)
      const ca = a.map(x => strip(x, ir, schema))
      const cb = b.map(x => strip(x, ir, schema))
      const ka = ca.map(stable)
      const kb = cb.map(stable)
      if (ka.length === kb.length && ka.every((k, i) => k === kb[i])) return
      const pairs = commonPairs(ka, kb)
      // a run of k removed and k added items at the same place: edits inside items
      const keptA = new Set(pairs.map(p => p[0]))
      const keptB = new Set(pairs.map(p => p[1]))
      const edited: [number, number][] = []
      const gaps = [...pairs, [ca.length, cb.length] as [number, number]]
      let ia = 0
      let ib = 0
      for (const [pa, pb] of gaps) {
        if (pa - ia === pb - ib && pa > ia && Array.from({ length: pa - ia }, (_, n) => samePlace(ca[ia + n], cb[ib + n])).every(Boolean)) {
          for (let n = 0; n < pa - ia; n++) {
            edited.push([ia + n, ib + n])
            keptA.add(ia + n)
            keptB.add(ib + n)
          }
        }
        ia = pa + 1
        ib = pb + 1
      }
      const added = capList(cb.filter((_, i) => !keptB.has(i)))
      const removed = capList(ca.filter((_, i) => !keptA.has(i)))
      if (added.list.length || removed.list.length) {
        fields.changed++
        emit({
          path,
          ...withTitle(s),
          kind: 'items',
          added: added.list,
          removed: removed.list,
          unchanged: pairs.length,
          ...(added.cut || removed.cut ? { cut: true as const } : {})
        })
      }
      for (const [x, y] of edited) walk(ca[x], cb[y], `${path}/${y}`, ir)
      return
    }
    if (stable(a) === stable(b)) return
    fields.changed++
    if (isText(a, b)) {
      const t = textChange(path, a, b as string)
      lines.added += t.added
      lines.removed += t.removed
      lines.unchanged += t.unchanged
      emit({ ...t.change, ...withTitle(s) } as Change)
      return
    }
    const ca = capValue(a)
    const cb = capValue(b)
    emit({
      path,
      ...withTitle(s),
      kind: 'value',
      ...(a === undefined ? {} : { before: ca.value }),
      ...(b === undefined ? {} : { after: cb.value }),
      ...(ca.cut || cb.cut ? { cut: true as const } : {})
    })
  }

  walk(before, after, '', schema ? resolve([schema], schema) : undefined)

  const changes: Change[] = []
  let size = 0
  for (const c of all) {
    const len = JSON.stringify(c).length
    if (size + len > PREVIEW_MAX_CHARS && changes.length > 0) { cut = true; break }
    changes.push(c)
    size += len
  }
  if (all.some(c => c.cut)) cut = true
  return { changes, fields, lines, cut }
}
