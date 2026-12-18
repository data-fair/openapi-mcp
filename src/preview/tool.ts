import { granted } from '../scopes.ts'
import type { CallContext, SecurityRequirement, Tool, ToolResult } from '../types.ts'
import type { Change, ChangePreview } from './types.ts'

/** The name of the tool previewing a write. */
export const PREVIEW_TOOL = 'preview_change'

/** The `_meta` key a covered write tool carries: `{ tool: PREVIEW_TOOL }`. */
export const PREVIEW_META = 'data-fair/preview'

/**
 * The request `_meta` key a form call carries the revision of its preview under (a string): a
 * call that can store is refused when the session changed since.
 */
export const PREVIEW_REVISION_META = 'data-fair/preview-revision'

/** The marker of a write tool `preview_change` covers. */
export const previewMeta = (): Record<string, unknown> => ({ [PREVIEW_META]: { tool: PREVIEW_TOOL } })

/** What a call of one write tool would change. */
export interface PreviewSource {
  /** the covered tool */
  toolName: string
  security?: SecurityRequirement[]
  /** the source as offered to a token holding these scopes, or none; absent, `security` decides */
  forScopes?: (scopes: string[]) => PreviewSource | undefined
  /** throws when the call would be refused, or the change cannot be read */
  preview (args: Record<string, unknown>, ctx?: CallContext): Promise<ChangePreview>
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Every alternative of every source's security: the tool is offered when one source is. */
function mergedSecurity (sources: PreviewSource[]): SecurityRequirement[] | undefined {
  if (sources.some(s => !s.security)) return undefined
  const seen = new Map<string, SecurityRequirement>()
  for (const s of sources) for (const r of s.security!) seen.set(JSON.stringify(r), r)
  return [...seen.values()]
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

const short = (v: unknown) => {
  const s = JSON.stringify(v) ?? 'undefined'
  return s.length > 120 ? `${s.slice(0, 120)}…` : s
}

function renderChange (c: Change): string {
  const head = `- ${c.path || '/'}${c.title ? ` (${c.title})` : ''}`
  if (c.kind === 'text') return [`${head}: text, ${plural(c.unchanged, 'unchanged line')}`, ...c.lines.map(l => `  ${l.op} ${l.text}`)].join('\n')
  if (c.kind === 'items') return `${head}: ${plural(c.added.length, 'item')} added, ${c.removed.length} removed, ${c.unchanged} unchanged`
  if (!('before' in c)) return `${head}: added ${short(c.after)}`
  if (!('after' in c)) return `${head}: removed ${short(c.before)}`
  return `${head}: ${short(c.before)} → ${short(c.after)}`
}

/** A short text rendering of a preview, for a client that reads no structured content. */
export function renderPreview (p: ChangePreview): string {
  const target = [p.target.creates && p.summary.persists && 'creates a new record:', p.target.title, p.target.label && `"${p.target.label}"`, p.target.draft && '(draft)'].filter(Boolean).join(' ')
  const { fields, lines } = p.summary
  const facts = [
    p.summary.noChange ? 'no change' : `${fields.changed} changed, ${fields.added} added, ${fields.removed} removed fields; ${lines.added} lines added, ${lines.removed} removed, ${lines.unchanged} unchanged`,
    p.summary.equalsLive === true ? 'the result equals the live version' : undefined,
    p.summary.unsavedIncluded ? 'the save includes earlier unsaved edits' : undefined,
    p.summary.defaultsStored
      ? `the save also stores ${plural(p.summary.defaultsStored.count, 'default value')} the stored document lacks (${p.summary.defaultsStored.paths.join(', ')}${p.summary.defaultsStored.count > p.summary.defaultsStored.paths.length ? ', …' : ''})`
      : undefined,
    p.summary.persists ? undefined : 'the call changes only the form session, nothing is stored'
  ].filter(Boolean)
  return [
    `${target ? `${target}: ` : ''}${facts.join('; ')}.`,
    ...p.changes.map(renderChange),
    ...(p.cut ? ['(cut: more changes or longer values than shown)'] : [])
  ].join('\n')
}

/**
 * One read-only tool answering what a call of a covered write tool would change, without making
 * it: `{ tool, arguments }`, the call as the write tool would get it. Undefined without sources.
 */
export function buildPreviewTool (sources: PreviewSource[]): Tool | undefined {
  if (!sources.length) return undefined
  const names = sources.map(s => s.toolName)
  const tool: Tool = {
    name: PREVIEW_TOOL,
    title: 'Preview a change',
    description: 'What a call of a write tool would change, without making it: the target, counts of changed fields and lines, and each change by JSON pointer. Changes nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', enum: names, description: 'The write tool whose call to preview.' },
        arguments: { type: 'object', description: 'The arguments of that call, as the tool would get them.' }
      },
      required: ['tool', 'arguments']
    },
    annotations: { readOnlyHint: true },
    security: mergedSecurity(sources),
    forScopes (scopes) {
      const kept = sources.flatMap(s => {
        if (s.forScopes) return s.forScopes(scopes) ?? []
        return granted(s.security, scopes) ? [s] : []
      })
      if (kept.length === sources.length && kept.every((s, i) => s === sources[i])) return tool
      return buildPreviewTool(kept)
    },
    async execute (params, ctx): Promise<ToolResult> {
      const source = sources.find(s => s.toolName === params?.tool)
      if (!source) return { isError: true, text: `"tool" must name one of the tools a preview covers: ${names.join(', ')}.` }
      if (!isRecord(params.arguments)) return { isError: true, text: '"arguments" must be an object: the arguments of the call to preview.' }
      try {
        const preview = await source.preview(params.arguments, ctx)
        return { text: renderPreview(preview), structuredContent: preview }
      } catch (err) {
        return { isError: true, text: `Preview failed: ${err instanceof Error ? err.message : String(err)}` }
      }
    }
  }
  return tool
}
