import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js'
import { diffArrays } from 'diff'
import type { JsonSchema } from '../types.ts'
import type { Change, ChangePreview } from './types.ts'

export const CHANGE_MAX_CHARS = 1500
export const PREVIEW_MAX_CHARS = 6000
export const TEXT_MIN_CHARS = 200
/** beyond this many added and removed lines or items, the middle is all removed then all added */
const EDIT_MAX_LENGTH = 2000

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
 * The pairs of indexes two sequences of comparable keys keep in common, by jsdiff's Myers diff,
 * whose cost grows with the size of the change. Past EDIT_MAX_LENGTH edits it gives up: only the
 * common head and tail are kept, the middle is all removed then all added.
 */
function commonPairs (a: string[], b: string[]): [number, number][] {
  const pairs: [number, number][] = []
  const parts = diffArrays(a, b, { maxEditLength: EDIT_MAX_LENGTH })
  if (parts) {
    let i = 0
    let j = 0
    for (const part of parts) {
      const n = part.count ?? part.value.length
      if (part.added) j += n
      else if (part.removed) i += n
      else for (let k = 0; k < n; k++) pairs.push([i++, j++])
    }
    return pairs
  }
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) { pairs.push([start, start]); start++ }
  let tail = 0
  while (tail < a.length - start && tail < b.length - start && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  for (let k = tail; k > 0; k--) pairs.push([a.length - k, b.length - k])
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

const LINK = /^(https?:\/\/|\/|mailto:)/
const OUTLINE_TEXT_CHARS = 60

/**
 * One line for an item: its type, the head of its first texts, and every link it holds, nested items included. What a
 * reviewer needs of an item too large to show whole: what it is, and where it sends visitors.
 */
function outline (v: unknown): string {
  if (!isObject(v)) return (JSON.stringify(v) ?? '').slice(0, OUTLINE_TEXT_CHARS)
  const texts: string[] = []
  const links: string[] = []
  const visit = (x: unknown) => {
    if (typeof x === 'string') {
      if (LINK.test(x)) { if (!links.includes(x)) links.push(x.slice(0, 200)) } else if (texts.length < 2 && x.trim()) texts.push(x.trim().slice(0, OUTLINE_TEXT_CHARS))
    } else if (Array.isArray(x)) x.forEach(visit)
    else if (isObject(x)) for (const [k, val] of Object.entries(x)) if (k !== 'type' && k !== 'uuid' && k !== 'id' && k !== '_id') visit(val)
  }
  visit(v)
  const kind = typeof v.type === 'string' ? `${v.type}: ` : ''
  return `${kind}${texts.join(' | ')}${links.length ? ` → ${links.join(', ')}` : ''}`
}

/** the items whole when they fit the cap, else an outline of each; cut only when the outlines do not fit either */
function capItems (list: unknown[]): { list: unknown[], cut: boolean } {
  const whole = capList(list)
  if (!whole.cut) return whole
  return capList(list.map(outline))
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

const deref = (s: unknown, root: JsonSchema | undefined): unknown => {
  if (!isObject(s) || typeof s.$ref !== 'string' || !s.$ref.startsWith('#/') || !root) return undefined
  let target: unknown = root
  for (const seg of s.$ref.slice(2).split('/')) target = isObject(target) ? target[seg.replaceAll('~1', '/').replaceAll('~0', '~')] : undefined
  return target
}

/** the `const` a branch fixes for the value itself (`.`) and for its properties, through $ref and allOf */
function constsOf (s: unknown, root: JsonSchema | undefined, depth = 0, out = new Map<string, unknown>()): Map<string, unknown> {
  if (!isObject(s) || depth > MAX_DEPTH) return out
  if ('const' in s) out.set('.', s.const)
  if (isObject(s.properties)) {
    for (const [k, p] of Object.entries(s.properties)) {
      const own = isObject(p) && 'const' in p ? p : deref(p, root)
      if (isObject(own) && 'const' in own) out.set(k, own.const)
    }
  }
  const target = deref(s, root)
  if (target) constsOf(target, root, depth + 1, out)
  if (Array.isArray(s.allOf)) for (const b of s.allOf) constsOf(b, root, depth + 1, out)
  return out
}

/** a copy without `$id`: a branch that is also one of the definitions compiles without a clash */
function withoutIds (value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutIds)
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) if (k !== '$id') out[k] = withoutIds(v)
  return out
}

interface BranchValidators { ajv: Ajv2020, defs: Record<string, unknown>, compiled: WeakMap<object, ValidateFunction | null> }

/** per root schema, so that what is compiled goes with its document */
const validatorsByRoot = new WeakMap<object, BranchValidators>()

/** whether a value validates against a branch, local refs resolved against the root's definitions */
function validates (branch: JsonSchema, value: unknown, root: JsonSchema | undefined): boolean {
  const key = root ?? branch
  let v = validatorsByRoot.get(key)
  if (!v) {
    v = {
      ajv: new Ajv2020({ strict: false, allErrors: false, validateFormats: false, logger: false }),
      defs: withoutIds({ $defs: root?.$defs, definitions: root?.definitions }) as Record<string, unknown>,
      compiled: new WeakMap()
    }
    validatorsByRoot.set(key, v)
  }
  let validate = v.compiled.get(branch)
  if (validate === undefined) {
    try {
      validate = v.ajv.compile({ ...v.defs, allOf: [withoutIds(branch)] })
    } catch {
      validate = null
    }
    v.compiled.set(branch, validate)
  }
  return !!validate?.(value)
}

/**
 * The branches of a oneOf / anyOf that describe `value`: those whose `const` values it carries
 * (a discriminating `type`), else the first it validates against, else all of them.
 */
function branchesFor (list: unknown[], value: unknown, root: JsonSchema | undefined): unknown[] {
  if (value === undefined) return list
  const fixed = list.map(b => constsOf(b, root))
  if (fixed.some(c => c.size)) {
    const matching = list.filter((_, i) => fixed[i].size > 0 && [...fixed[i]].every(([k, c]) =>
      sameValue(k === '.' ? value : isObject(value) ? value[k] : undefined, c)))
    if (matching.length) return matching
  }
  const first = list.find(b => isObject(b) && validates(b, value, root))
  return first ? [first] : list
}

/**
 * What the diff needs of a schema (title, readOnly, properties, items), through local $ref,
 * allOf and the branches of oneOf / anyOf: the branches `value` matches when it is given
 * (branchesFor), else all of them, their properties merged.
 */
function resolve (schemas: JsonSchema[], root: JsonSchema | undefined, value?: unknown): Resolved {
  const out: Resolved = { props: {}, items: [] }
  const visit = (s: unknown, depth: number) => {
    if (!isObject(s) || depth > MAX_DEPTH) return
    // a blank title (a schema hiding it in its form) is none: a later one, else the path, says what changed
    if (out.title === undefined && typeof s.title === 'string' && s.title.trim()) out.title = s.title
    if (s.readOnly === true) out.readOnly = true
    const target = deref(s, root)
    if (target) visit(target, depth + 1)
    if (isObject(s.properties)) {
      for (const [k, v] of Object.entries(s.properties)) if (isObject(v)) (out.props[k] ??= []).push(v)
    }
    if (isObject(s.items)) out.items.push(s.items)
    if (Array.isArray(s.allOf)) for (const b of s.allOf) visit(b, depth + 1)
    for (const key of ['oneOf', 'anyOf']) {
      const list = s[key]
      if (Array.isArray(list)) for (const b of branchesFor(list, value, root)) visit(b, depth + 1)
    }
  }
  for (const s of schemas) visit(s, 0)
  return out
}

const subSchema = (r: Resolved, key: string, root: JsonSchema | undefined, value?: unknown): Resolved | undefined =>
  r.props[key] ? resolve(r.props[key], root, value) : undefined

const itemSchema = (r: Resolved | undefined, root: JsonSchema | undefined, value?: unknown): Resolved | undefined =>
  r && r.items.length ? resolve(r.items, root, value) : undefined

/** the value without its readOnly properties, at any depth */
function strip (v: unknown, r: Resolved | undefined, root: JsonSchema | undefined): unknown {
  if (!r) return v
  if (Array.isArray(v)) {
    return r.items.length ? v.map(x => strip(x, itemSchema(r, root, x), root)) : v
  }
  if (isObject(v)) {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) {
      const kr = subSchema(r, k, root, x)
      if (kr?.readOnly) continue
      out[k] = strip(x, kr, root)
    }
    return out
  }
  return v
}

/** a value without the readOnly fields of `schema` (a document's root schema), at any depth */
export const withoutReadOnly = (v: unknown, schema: JsonSchema | undefined): unknown =>
  schema ? strip(v, resolve([schema], schema, v), schema) : v

/** deep equality of two JSON values, whatever the order of their keys */
export const sameValue = (a: unknown, b: unknown): boolean => stable(a) === stable(b)

/** the keys that name a list item, by the common conventions (a page block's uuid, a record's id or _id) */
const ITEM_IDS = ['uuid', 'id', '_id']
const isId = (v: unknown) => (typeof v === 'string' && v !== '') || typeof v === 'number'

/**
 * two items of a same-place run are one edited item when both carry the same identifier (uuid, id,
 * _id), whatever else changed; without one, only when both are scalars, or both objects of the same
 * type differing in at most one key: with the same keys and one value changed, or one key on one
 * side only and every other key equal (a field set or unset)
 */
const samePlace = (x: unknown, y: unknown) => {
  if (!isObject(x) || !isObject(y)) return typeof x !== 'object' && typeof y !== 'object'
  if (typeof x.type === 'string' && typeof y.type === 'string' && x.type !== y.type) return false
  // an identifier both carry names the item: the same one is that item edited, another one another item
  const id = ITEM_IDS.find(k => isId(x[k]) && isId(y[k]))
  if (id) return x[id] === y[id]
  const keys = new Set([...Object.keys(x), ...Object.keys(y)])
  let differing = 0
  for (const k of keys) {
    if (!(k in x) || !(k in y) || stable(x[k]) !== stable(y[k])) differing++
    if (differing > 1) return false
  }
  return true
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
        const inA = k in a && a[k] !== undefined
        const inB = k in b && b[k] !== undefined
        // the branch of a oneOf is the one the value after the call matches
        const ks = s && subSchema(s, k, schema, inB ? b[k] : a[k])
        if (ks?.readOnly) continue
        const p = `${path}/${escape(k)}`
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
      // per item: the items of one list can be different branches of a oneOf
      const ir = (x: unknown) => itemSchema(s, schema, x)
      const ca = a.map(x => strip(x, ir(x), schema))
      const cb = b.map(x => strip(x, ir(x), schema))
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
      const added = capItems(cb.filter((_, i) => !keptB.has(i)))
      const removed = capItems(ca.filter((_, i) => !keptA.has(i)))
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
      for (const [x, y] of edited) walk(ca[x], cb[y], `${path}/${y}`, ir(cb[y]))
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

  walk(before, after, '', schema ? resolve([schema], schema, after ?? before) : undefined)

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
