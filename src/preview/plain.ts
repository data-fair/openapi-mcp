/**
 * Change previews of plain operations (docs/x-agent.md#change-previews): the operation declares how the
 * current state of what it writes is read (`before`), and the preview is the diff of that state and the
 * state the call would leave: built from the request body of a PUT or PATCH, or read from the API (`after`)
 * for a call that sends no document, a publish turning the draft into the live version. The call's arguments are those of the
 * tool, validated as the tool does; the request built from them is the one the tool would send, and
 * is only read, never sent.
 */
import { buildRequest } from '../request.ts'
import { sharedReader, type ResolvedLabel } from '../labels.ts'
import { namedRead, type EditorRead } from '../editor/operations.ts'
import { pointerKeys, schemaAt, type Binding } from '../input.ts'
import { localize } from '../localize.ts'
import { diffValues, sameValue, withoutReadOnly } from './diff.ts'
import type { ChangePreview } from './types.ts'
import type { CallContext, JsonSchema, ResolvedOperation } from '../types.ts'

/** The reads of a plain write operation covered by a preview, checked against the document. */
export interface PlainPreviewOps {
  /** the current state of the written document */
  before: EditorRead
  /** the live version, when the write saves a draft of it; `body`: the part of the written document it is compared with */
  live?: EditorRead & { body?: string }
  /** the state a call that sends no document leaves, read from the API */
  after?: EditorRead
  /** the GET answering the schema of the values read, when declared (`schemaOperation` of after or before) */
  schema?: EditorRead
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** An operation's `before` and `live`, checked at load; undefined when it declares none. */
export function resolvePlainPreview (op: ResolvedOperation, doc: JsonSchema): PlainPreviewOps | undefined {
  const { before, live, after } = op.agent
  if (!before) {
    if (live) throw new Error(`${op.operationId}: live needs a before: the read of the state the write changes`)
    if (after) throw new Error(`${op.operationId}: after needs a before: the read of the state the call changes`)
    return undefined
  }
  if (after) {
    if (live) throw new Error(`${op.operationId}: after and live do not go together: a call that sends no document leaves the after read`)
    if (op.method === 'GET') throw new Error(`${op.operationId}: before is for a write, not a GET`)
    const names = op.params.filter(p => p.in === 'path').map(p => p.name)
    const schemaOperation = after.schemaOperation ?? before.schemaOperation
    const where = after.schemaOperation ? 'after.schemaOperation' : 'before.schemaOperation'
    const schema = schemaOperation ? namedRead(doc, { operation: schemaOperation }, op, names, where, false) : undefined
    return { before: namedRead(doc, before, op, names, 'before', false)!, after: namedRead(doc, after, op, names, 'after', false)!, ...(schema ? { schema } : {}) }
  }
  if (op.method !== 'PUT' && op.method !== 'PATCH') throw new Error(`${op.operationId}: before is for a PUT or a PATCH, not a ${op.method}`)
  if (op.requestBody?.kind !== 'json') throw new Error(`${op.operationId}: before needs a JSON request body`)
  const names = op.params.filter(p => p.in === 'path').map(p => p.name)
  const read = namedRead(doc, before, op, names, 'before', false)!
  const liveRead = namedRead(doc, live, op, names, 'live', false)
  return { before: read, ...(liveRead ? { live: { ...liveRead, ...(live!.body ? { body: live!.body } : {}) } } : {}) }
}

/** The names of the properties a schema declares, through allOf, oneOf and anyOf; undefined when it declares none. */
function propertyNames (schema: JsonSchema | undefined): string[] | undefined {
  const names = new Set<string>()
  const visit = (s: unknown, depth: number) => {
    if (!isRecord(s) || depth > 8) return
    if (isRecord(s.properties)) for (const k of Object.keys(s.properties)) names.add(k)
    for (const key of ['allOf', 'oneOf', 'anyOf']) {
      const list = s[key]
      if (Array.isArray(list)) for (const b of list) visit(b, depth + 1)
    }
  }
  visit(schema, 0)
  return names.size ? [...names] : undefined
}

/** The value without the top-level properties the body schema does not declare. */
const restrict = <T>(value: T, names: string[] | undefined): T =>
  names && isRecord(value) ? Object.fromEntries(Object.entries(value).filter(([k]) => names.includes(k))) as T : value

const valueAt = (value: unknown, pointer: string): unknown =>
  pointerKeys(pointer).reduce<unknown>((node, key) => isRecord(node) ? node[key] : undefined, value)

export interface PlainPreviewOptions {
  ops: PlainPreviewOps
  /** the operation's checked labels: the target of one that is a path parameter gives the target's label */
  labels: ResolvedLabel[]
  fetch: typeof fetch
  baseUrl: string
  locale: string
}

/**
 * What a call of a PUT or PATCH tool would change. `params` are the arguments, already validated and
 * coerced as the tool's own call does. Throws when the change cannot be stated: no body, or a
 * `before` that cannot be read. A label or a live read that fails is left out of the preview.
 */
export async function previewPlain (op: ResolvedOperation, bindings: Binding[], params: Record<string, unknown>, ctx: CallContext | undefined, options: PlainPreviewOptions): Promise<ChangePreview> {
  const { ops, labels, fetch: fetchFn, baseUrl } = options
  // the request the tool would send: only its body is used, and only when the call writes one
  const text = ops.after ? '' : await buildRequest(op, bindings, params, baseUrl).text()
  const body: unknown = text ? JSON.parse(text) : undefined
  // a PUT may replace a whole list (permissions); a PATCH merges, so it needs an object
  const list = op.method === 'PUT' && Array.isArray(body)
  if (!ops.after && !isRecord(body) && !list) throw new Error('the call has no JSON object body to write')

  const pathValues: Record<string, unknown> = {}
  for (const b of bindings) if (b.kind === 'path') pathValues[b.apiName] = params[b.toolName]
  const own = (read: EditorRead) => Object.fromEntries(read.op.params.filter(p => p.in === 'path').map(p => [p.name, pathValues[p.name]]))
  // the label, before and live reads often name one GET: read it once
  const readOnce = sharedReader(ctx, fetchFn, baseUrl)
  // a read that fails is no value
  const soft = async (read: EditorRead): Promise<{ value: unknown } | undefined> => {
    try {
      const result = await readOnce(read.op, own(read), read.field)
      return 'error' in result ? undefined : result
    } catch {
      return undefined
    }
  }
  const labelOf = labels.find(l => bindings.some(b => b.kind === 'path' && b.toolName === l.target))
  const reading = Promise.all([
    labelOf ? readOnce(labelOf.read, { [labelOf.idParam]: params[labelOf.target] }, labelOf.field).catch(() => undefined) : undefined,
    ops.live ? soft(ops.live) : undefined
  ])
  const current = await readOnce(ops.before.op, own(ops.before), ops.before.field)
  if ('error' in current) {
    await reading
    throw new Error(`the current state could not be read (${current.error})`)
  }

  if (ops.after) {
    // the declared schema of the values, read like them; a failed read leaves the response schema
    const declared = ops.schema ? await soft(ops.schema) : undefined
    const schema = declared && typeof declared.value === 'object' && declared.value !== null ? declared.value as JsonSchema : undefined
    return await previewRead(op, ops, current.value, await readOnce(ops.after.op, own(ops.after), ops.after.field), await reading, options.locale, schema)
  }

  const schema = op.requestBody!.schema
  const names = propertyNames(schema)
  const before = restrict(current.value, names)
  if (list ? !Array.isArray(before) : !isRecord(before)) throw new Error(`the current state is not ${list ? 'a list' : 'an object'}`)
  const sent = body as Record<string, unknown>
  const after = list ? body : restrict(op.method === 'PUT' ? sent : { ...before as Record<string, unknown>, ...sent }, names)
  const diff = diffValues(before, after, schema)

  const [label, live] = await reading
  const part = ops.live?.body
  const livePart = part ? live?.value : restrict(live?.value, names)
  const partSchema = part ? schemaAt(schema, part) : schema
  const title = localize(op.agent.title, options.locale)
  return {
    target: {
      ...(title ? { title } : {}),
      ...(label && 'value' in label && typeof label.value === 'string' ? { label: label.value } : {}),
      ...(ops.live ? { draft: true } : {})
    },
    summary: {
      fields: diff.fields,
      lines: diff.lines,
      noChange: diff.changes.length === 0 && !diff.cut,
      // a plain write is the request itself: it always stores what it sends
      persists: true,
      ...(live ? { equalsLive: sameValue(withoutReadOnly(part ? valueAt(after, part) : after, partSchema), withoutReadOnly(livePart, partSchema)) } : {})
    },
    changes: diff.changes,
    cut: diff.cut
  }
}

/** The schema of a read at its field: what the diff knows of the values (readOnly fields left out). */
const responseSchemaAt = (read: EditorRead): JsonSchema | undefined => read.field ? schemaAt(read.op.responseSchema, read.field) : read.op.responseSchema

/** The preview of a call that sends no document: the diff of the before and after reads, in the after read's schema. */
async function previewRead (op: ResolvedOperation, ops: PlainPreviewOps, before: unknown, read: { value: unknown } | { error: string }, [label]: [unknown, unknown], locale: string, declared?: JsonSchema): Promise<ChangePreview> {
  if ('error' in read) throw new Error(`the state the call leaves could not be read (${read.error})`)
  const schema = declared ?? responseSchemaAt(ops.after!)
  const diff = diffValues(before, read.value, schema)
  const title = localize(op.agent.title, locale)
  return {
    target: {
      ...(title ? { title } : {}),
      ...(label && typeof label === 'object' && 'value' in label && typeof label.value === 'string' ? { label: label.value } : {})
    },
    summary: {
      fields: diff.fields,
      lines: diff.lines,
      noChange: diff.changes.length === 0 && !diff.cut,
      persists: true
    },
    changes: diff.changes,
    cut: diff.cut
  }
}
