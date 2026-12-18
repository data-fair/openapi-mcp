import { AsyncLocalStorage } from 'node:async_hooks'
import { buildSessionSpec, createSchemaRegistry, declaredCompileOptions, type EditorContext } from './session-spec.ts'
import { bridgeTool, formPreviewSource, isReadOnlyFormTool, neutralText, FORM_ARG, FORM_PREFIX, type EditorForm, type FormTool } from './bridge.ts'
import { uncheckedLine } from './server-copy.ts'
import { localize } from '../localize.ts'
import { sharedReader, type SharedReader } from '../labels.ts'
import { diffValues, sameValue, withoutReadOnly } from '../preview/diff.ts'
import type { PreviewSource } from '../preview/tool.ts'
import { PREVIEW_MAX_DEFAULT_PATHS } from '../preview/types.ts'
import type { EditorOperations, EditorRead } from './operations.ts'
import type { CallContext, JsonSchema, Tool } from '../types.ts'
import { FormSessions } from './form-sessions.ts'

/** Stands for the form title in the bootstrap session's text, then taken out by neutralText. */
const SENTINEL = 'FORMTITLESENTINEL'

/**
 * The form tool call in progress, told when its save's answer is not the stored document. Per
 * call, not per session: a session runs several calls at once (a read during a save), and a
 * flag on the session would give one call's line to another.
 */
const uncheckedCall = new AsyncLocalStorage<{ unchecked: boolean }>()

/**
 * A document with the defaults the session's form adds on load and without the empty lists it
 * drops, nothing else changed; else, for a value the form cannot load, as it is.
 */
function normalized (session: any, value: unknown): unknown {
  try {
    return session.normalizeAdditive(value)
  } catch {
    return value
  }
}

/** A document as a load leaves it in the session's form, every fill included; else as `normalized`. */
function asLoaded (session: any, value: unknown): unknown {
  try {
    return session.asLoaded(value)
  } catch {
    return normalized(session, value)
  }
}

const STUB_SPEC = {
  load: () => ({}),
  schema: () => ({ type: 'object', properties: {} }),
  // never called: every editor operation has a write operation, and a session without a save
  // function publishes itself read-only (no `save` option on its writes, a skill that says
  // saveForm refuses)
  save: async () => ({ version: undefined }),
  title: SENTINEL,
  prefixName: FORM_PREFIX
}

/** One editor operation of the document, resolved, with the agent guide its declared schema carries. */
export interface EditorEntry {
  ops: EditorOperations
  /** the `x-agent-guide` of the declared request body, after prepareEditorSchema; unknown for a fetched schema */
  guide?: string
}

export interface EditorGroup {
  tools: Tool[]
  /** what a call of each write tool would change: one source per write verb */
  previews: PreviewSource[]
  /** the json-layout fill-form skill over every form, with each declared schema's guide */
  skill: string
  /** each form's value of `form` and its title */
  forms: { name: string, title: string }[]
}

/**
 * The form tools of a document: one group over every editor operation, the operation chosen
 * per call by the `form` argument. Eight tools whatever the number of forms.
 *
 * Descriptors come from a throwaway session over a literal stub: `getTools()` throws
 * while a session is closed, but `load()` must publish names, descriptions and input
 * schemas before any record is named and without touching the API. Taking them from the
 * package rather than retyping them keeps the text an agent reads in one place.
 */
export async function buildEditorGroup (entries: EditorEntry[], ctx: EditorContext): Promise<EditorGroup> {
  const { createFormSession } = await import('@json-layout/agents')
  const registry = createSchemaRegistry()
  // The caller's sessions when it rebuilds the tools of one document (they outlive the build:
  // an agent's unsaved edits survive it), else this build's own.
  const sessions = ctx.sessions ?? new FormSessions()

  const bootstrap = createFormSession(STUB_SPEC as any)
  await bootstrap.open()
  const descriptors: FormTool[] = bootstrap.getTools().map((t: FormTool) => ({ ...t, description: neutralText(t.description, SENTINEL) }))
  const genericSkill = neutralText(bootstrap.getSkill(), SENTINEL)
  bootstrap.close()

  const forms: EditorForm[] = entries.map(({ ops, guide }) => {
    const op = ops.write
    const pathParams = op.params.filter(p => p.in === 'path')
    const title = localize(op.agent.title, ctx.locale) ?? op.operationId
    // One session per caller, form and record: two users editing the same record must not
    // share one. Without an identity the process is one caller (stdio) and sessions are global.
    // A preview may open the session first: the notice of lost edits waits on the session for
    // the call it previewed, which the agent reads.
    const openSession = async (pathValues: Record<string, unknown>, callCtx: CallContext | undefined): Promise<{ session: any, lostEdits?: string }> => {
      const key = `${callCtx?.identity ?? ''}:${op.toolName}:${pathParams.map(p => String(pathValues[p.name])).join(':')}`
      const { session, lostEdits } = await sessions.resume(key, async () => {
        const spec: any = buildSessionSpec(ops, pathValues, ctx, registry, () => { const call = uncheckedCall.getStore(); if (call) call.unchecked = true })
        // the records of one schema compile it once (registry.shared)
        spec.schema = await registry.shared(spec.schema)
        const compileOptions = declaredCompileOptions(((await spec.schema()) as { schema: unknown }).schema)
        if (compileOptions) spec.compileOptions = compileOptions
        const created: any = createFormSession(spec)
        await created.open()
        return created
      })
      const pending: string | undefined = lostEdits ?? session.pendingLostEdits
      session.pendingLostEdits = undefined
      return { session, ...(pending ? { lostEdits: pending } : {}) }
    }
    // A declared read of the target, with the call's context; a failed one is no value.
    const readTarget = async (readOnce: SharedReader, read: EditorRead | undefined, pathValues: Record<string, unknown>): Promise<{ value: unknown } | undefined> => {
      if (!read) return undefined
      const own: Record<string, unknown> = {}
      for (const p of read.op.params) if (p.in === 'path') own[p.name] = pathValues[p.name]
      try {
        const result = await readOnce(read.op, own, read.field)
        return 'error' in result ? undefined : result
      } catch {
        return undefined
      }
    }
    return {
      name: op.toolName,
      title,
      pathParams,
      openWorldHint: op.agent.annotations?.openWorldHint,
      security: op.security,
      async preview (toolName, pathValues, args, callCtx) {
        // label and live often name one GET: read it once
        const readOnce = sharedReader(callCtx, ctx.fetch, ctx.baseUrl)
        const reads = Promise.all([readTarget(readOnce, ops.label, pathValues), readTarget(readOnce, ops.live, pathValues)])
        const { session, lostEdits } = await openSession(pathValues, callCtx)
        if (lostEdits) session.pendingLostEdits = lostEdits
        const previewed = await session.preview(toolName, args)
        // the session's own schema: what its form validates, refs and readOnly included
        const schema: JsonSchema | undefined = session.layout?.compiledLayout?.schema
        const persists = previewed.saves || args.save === true || args.save === 'true' || session.saveMode === 'auto'
        // a create form's save adds a record: measured against the empty document, whatever the
        // unsaved draft of the session (a held save leaves the previous record's values in it)
        const creates = !ops.read && persists
        const diff = diffValues(creates ? {} : previewed.before, previewed.after, schema)
        const [label, live] = await reads
        // measured against {}, the defaults the form fills are already added paths of the changes
        const defaults: string[] = persists && !creates && Array.isArray(previewed.defaultsStored) ? previewed.defaultsStored : []
        return {
          target: { title, ...(!ops.read ? { creates: true } : {}), ...(typeof label?.value === 'string' ? { label: label.value } : {}), ...(ops.live ? { draft: true } : {}), ...(op.agent.annotations?.destructiveHint === true ? { destructive: true } : {}) },
          summary: {
            fields: diff.fields,
            lines: diff.lines,
            noChange: diff.changes.length === 0 && !diff.cut,
            // a call that would not save changes only the caller's session
            // The session decides again at call time (a save in flight settles, another
            // conversation of the caller makes the form valid): asking to save, or an auto-save
            // session, may store, so only a call that cannot store in any state says false.
            persists,
            // the defaults the form adds and the empty lists it drops are not a difference with
            // live; anything else the form would strip from it is. A reload's after is the form
            // the reload builds, every fill included: live is filled the same way
            ...(live ? { equalsLive: sameValue(withoutReadOnly(previewed.after, schema), withoutReadOnly(toolName === `${FORM_PREFIX}reloadForm` ? asLoaded(session, live.value) : normalized(session, live.value), schema)) } : {}),
            ...(previewed.saves && !creates ? { unsavedIncluded: previewed.unsavedIncluded } : {}),
            // hidden from the change as the form holds them, but written by the save: disclosed
            ...(defaults.length ? { defaultsStored: { count: defaults.length, paths: defaults.slice(0, PREVIEW_MAX_DEFAULT_PATHS) } } : {})
          },
          changes: diff.changes,
          cut: diff.cut,
          ...(typeof previewed.revision === 'string' ? { revision: previewed.revision } : {})
        }
      },
      async resolve (toolName, pathValues, callCtx) {
        const { session, lostEdits } = await openSession(pathValues, callCtx)
        const found: FormTool | undefined = session.getTools().find((t: FormTool) => t.name === toolName)
        if (!found) throw new Error(`the session has no tool named "${toolName}"`)
        const guided = guide === undefined && toolName === `${FORM_PREFIX}describeState` ? withFetchedGuide(found, session) : found
        // an agent that comes back to a form whose session was dropped must not go on as if
        // its unsaved edits were still there
        const tool = lostEdits ? withLeadingText(guided, lostEdits) : guided
        // A session that creates records empties its form after a save: nothing to check.
        if (!ops.read) return tool
        return {
          ...tool,
          async execute (args, options) {
            // the call's own flag: another call of the session may run meanwhile
            const call = { unchecked: false }
            const result = await uncheckedCall.run(call, () => tool.execute(args, options))
            if (!call.unchecked || result.isError) return result
            return { ...result, content: [...(result.content ?? []), { type: 'text', text: uncheckedLine(`${FORM_PREFIX}reloadForm with ${FORM_ARG} "${op.toolName}"`) }] }
          }
        }
      }
    }
  })

  const tools = descriptors.map(descriptor => bridgeTool(descriptor, forms, ctx.locale))
  const previews = descriptors.filter(d => !isReadOnlyFormTool(d.name)).map(d => formPreviewSource(d.name, forms))
  return { tools, previews, skill: groupSkill(genericSkill, entries, forms, ctx.locale), forms: forms.map(f => ({ name: f.name, title: f.title })) }
}

/** A tool whose answer starts with a text, the first time it is called. */
function withLeadingText (tool: FormTool, text: string): FormTool {
  return {
    ...tool,
    // options carry the revision a save is checked against: never dropped
    async execute (args, options) {
      const result = await tool.execute(args, options)
      return { ...result, content: [{ type: 'text', text: `${text}\n` }, ...(result.content ?? [])] }
    }
  }
}

/**
 * A fetched schema's `x-agent-guide` is known once a session compiled it, too late for the
 * group's skill: the first describeState of the session leads with it, or nothing would ever
 * show the agent what the schema's author wrote for it.
 */
function withFetchedGuide (tool: FormTool, session: any): FormTool {
  return {
    ...tool,
    async execute (args, options) {
      const result = await tool.execute(args, options)
      const agentGuide: unknown = session.layout?.compiledLayout?.agentGuide
      if (result.isError || session.guideShown || typeof agentGuide !== 'string' || !agentGuide.trim()) return result
      session.guideShown = true
      return { ...result, content: [{ type: 'text', text: `About this form, from its schema:\n${agentGuide.trim()}\n` }, ...(result.content ?? [])] }
    }
  }
}

/** The generic guide to the tools, then the forms and the guide of each declared schema. */
function groupSkill (generic: string, entries: EditorEntry[], forms: EditorForm[], locale: string): string {
  const list = forms.map((f, i) => {
    const params = f.pathParams.map(p => p.name)
    // the operation's x-agent description: what a tool's description would have said of it
    const description = localize(entries[i].ops.write.agent.description, locale)?.trim()
    return `- \`${f.name}\`: ${f.title}${params.length ? ` (${params.join(', ')})` : ''}${description ? `. ${description}` : ''}`
  }).join('\n')
  const about = entries.flatMap(({ guide }, i) => guide?.trim()
    ? [`## About ${forms[i].title} (${FORM_ARG}: "${forms[i].name}")\n\n${guide.trim()}`]
    : [])
  return [
    generic.trimEnd(),
    `## Forms\n\nEvery ${FORM_PREFIX}* tool takes "${FORM_ARG}", the form it edits, and the parameters naming its document; each form and document keeps its own edits until saved or reloaded.\n\n${list}`,
    ...about
  ].join('\n\n') + '\n'
}
