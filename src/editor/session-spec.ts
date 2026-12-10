import { createHash } from 'node:crypto'
import { localize } from '../localize.ts'
import { FORM_PREFIX } from './bridge.ts'
import { editorRequest, type EditorOperations } from './operations.ts'
import { sameShape } from './server-copy.ts'
import type { AgentEditor, JsonSchema } from '../types.ts'
import type { FormSessions } from './form-sessions.ts'

export interface EditorContext {
  doc: JsonSchema
  baseUrl: string
  fetch: typeof globalThis.fetch
  locale: string
  /** adapts a form schema before json-layout compiles it; given a copy */
  prepareSchema: (schema: JsonSchema) => JsonSchema | Promise<JsonSchema>
  /** the caller's form sessions, shared by the builds of one document; the build's own by default */
  sessions?: FormSessions
}

interface SchemaRegistry {
  get (ops: EditorOperations, pathParams: Record<string, unknown>, ctx: EditorContext): () => Promise<unknown>
}

const editorOf = (ops: EditorOperations): AgentEditor => ops.write.agent.editor === true ? {} : (ops.write.agent.editor ?? {})

async function json (ctx: EditorContext, request: Request): Promise<{ text: string, value: unknown }> {
  const response = await ctx.fetch(request)
  const text = await response.text()
  if (!response.ok) throw new Error(`${request.method} ${request.url} failed: ${response.status} ${text.slice(0, 200)}`)
  return { text, value: text ? JSON.parse(text) : undefined }
}

/**
 * One schema closure per distinct schema, shared by every session that needs it.
 *
 * `resolveCompiledLayout` caches compiled layouts against the schema *function object*,
 * so a fresh closure per session means a fresh compilation per session. Keyed by what the
 * schema request actually depends on: the operation, its own path parameters and the fixed
 * query (for the lines of a table, the table, not the line).
 */
export function createSchemaRegistry (): SchemaRegistry {
  const closures = new Map<string, () => Promise<unknown>>()
  return {
    get (ops, pathParams, ctx) {
      const editor = editorOf(ops)
      if (!ops.schema) {
        // No schemaOperation: the declared request body is the schema, constant for the
        // life of the process, so one closure for the operation is the same rule.
        const key = `declared:${ops.write.operationId}`
        let closure = closures.get(key)
        if (!closure) {
          const declared = ops.write.requestBody!.schema
          closure = async () => ({ schema: await ctx.prepareSchema(structuredClone(declared)), version: ops.write.operationId })
          closures.set(key, closure)
        }
        return closure
      }
      const own: Record<string, unknown> = {}
      for (const p of ops.schema.params) if (p.in === 'path') own[p.name] = pathParams[p.name]
      const key = `${ops.schema.operationId}:${JSON.stringify(own)}:${JSON.stringify(editor.schemaParams ?? {})}`
      let closure = closures.get(key)
      if (!closure) {
        closure = async () => {
          const request = editorRequest(ops.schema!, own, editor.schemaParams ?? {}, undefined, ctx.baseUrl)
          const { text, value } = await json(ctx, request)
          // the body's hash: it changes when the schema does, with no validator header needed
          return { schema: await ctx.prepareSchema(value as JsonSchema), version: createHash('sha1').update(text).digest('hex') }
        }
        closures.set(key, closure)
      }
      return closure
    }
  }
}

/** `onUncheckedSave` hears of each successful save whose response is not the stored document. */
export function buildSessionSpec (ops: EditorOperations, pathParams: Record<string, unknown>, ctx: EditorContext, registry: SchemaRegistry, onUncheckedSave?: () => void): object {
  const read = ops.read
  return {
    title: localize(ops.write.agent.title, ctx.locale) ?? ops.write.operationId,
    // the group's names: what a result says to call next must be a tool the agent has
    prefixName: FORM_PREFIX,
    schema: registry.get(ops, pathParams, ctx),
    load: async () => {
      // no document: the session creates records, and empties its form after each save
      if (!read) return { data: undefined, version: undefined }
      const own: Record<string, unknown> = {}
      for (const p of read.params) if (p.in === 'path') own[p.name] = pathParams[p.name]
      const { value } = await json(ctx, editorRequest(read, own, editorOf(ops).readParams ?? {}, undefined, ctx.baseUrl))
      return { data: value, version: undefined }
    },
    // `context.base` goes unused: both target operations replace the whole document, so
    // there is nothing to diff against.
    save: async (data: unknown) => {
      const own: Record<string, unknown> = {}
      for (const p of ops.write.params) if (p.in === 'path') own[p.name] = pathParams[p.name]
      const { text, value } = await json(ctx, editorRequest(ops.write, own, {}, data, ctx.baseUrl))
      // The stored document goes back to the session, which loads it into the form and
      // names the fields the server changed (derived, normalized, stamped). A body that is
      // something else (none, an acknowledgment, an envelope) must not replace the form.
      if (text !== '' && sameShape(data, value)) return { data: value, version: undefined }
      onUncheckedSave?.()
      return { version: undefined }
    },
    // json-layout's fetch (getItems URLs) answers the parsed body, not a Response
    options: { fetch: async (url: string, init?: RequestInit) => (await json(ctx, new Request(url, init))).value, fetchBaseURL: ctx.baseUrl }
  }
}
