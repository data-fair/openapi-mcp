import { createHash } from 'node:crypto'
import { localize } from './localize.ts'
import type { AgentSkill, Skill, SkillBodyFetcher } from './types.ts'

const MAX_DESCRIPTION = 1024

/** `sha256:` + 64 lowercase hex over the UTF-8 bytes of `text`. */
export const digestOf = (text: string): string => `sha256:${createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')}`

/** The resource a skill is served at: what instructions entries point to. */
export const skillUri = (skill: Pick<Skill, 'name'>): string => `skill://${skill.name}/SKILL.md`

const withTools = (text: string, tools?: string[]) => tools?.length ? `${text}\n\nTools: ${tools.join(', ')}` : text

/** A served SKILL.md carries its own frontmatter, rebuilt from the entry; the file's is dropped. */
const stripFrontmatter = (text: string) => text.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, '')

/** Never throws: a link that cannot be resolved becomes an error on its skill, not a failed load. */
function resolveHref (href: string, base: string | undefined): { url: string } | { error: string } {
  try {
    return { url: new URL(href).href }
  } catch {}
  if (!base) return { error: `relative link ${href} has no base URL to resolve against` }
  try {
    return { url: new URL(href, base).href }
  } catch {
    return { error: `cannot resolve link ${href} against ${base}` }
  }
}

/** Fetches a linked body with the load-time fetch, reporting failures instead of throwing. */
export function defaultSkillFetcher (fetchFn: typeof fetch): SkillBodyFetcher {
  return async (url) => {
    try {
      const res = await fetchFn(url, { headers: { accept: 'text/markdown, text/plain;q=0.9, */*;q=0.1' } })
      if (!res.ok) return { error: `HTTP ${res.status}` }
      return { text: await res.text() }
    } catch (err: any) {
      return { error: `fetch failed: ${err?.message ?? err}` }
    }
  }
}

/**
 * A document's `skills` with their bodies:
 * inline, linked (resolved against `base`), or the description itself. A body that cannot be read
 * leaves the skill listed with an `error`, so a broken link never takes a service down.
 */
export async function resolveSkills (skills: AgentSkill[] | undefined, locale: string, base: string | undefined, fetchBody: SkillBodyFetcher): Promise<Skill[]> {
  const out: Skill[] = []
  for (const skill of skills ?? []) {
    const description = (localize(skill.description, locale) ?? '').trim()
    let text: string | undefined
    let error: string | undefined
    const href = localize(skill.href, locale)
    if (href) {
      const resolved = resolveHref(href, base)
      if ('error' in resolved) {
        error = resolved.error
      } else {
        const res = await fetchBody(resolved.url)
        if ('error' in res) error = `${res.error} (${resolved.url})`
        else text = stripFrontmatter(res.text).trim()
      }
    } else {
      text = (localize(skill.body, locale) ?? description).trim()
    }
    const body = text === undefined ? '' : withTools(text, skill.tools)
    out.push({ name: skill.name, description, body, digest: digestOf(body), tools: skill.tools, ...(skill.activation ? { activation: skill.activation } : {}), ...(error ? { error } : {}) })
  }
  return out
}

/** Level 1 of the Agent Skills disclosure: what each skill is for, and the resource to read. Never a body. */
export function skillEntries (skills: Skill[]): string {
  return skills.map(s => {
    const tools = s.tools?.length ? `Tools: ${s.tools.join(', ')}\n` : ''
    return `## ${s.name}\n\n${s.description}\n\n${tools}Read it as the MCP resource ${skillUri(s)}.`
  }).join('\n\n')
}

/**
 * The skill of an editor group: the json-layout fill-form skill its session generated. Its
 * name is the group's tool prefix in kebab case; its description, the operation's title.
 */
/** The skill of a document's form tools, named after their prefix: one for every editor operation. */
export function editorSkill (body: string, tools: string[], forms: { name: string, title: string }[]): Skill {
  const description = `How to use the form_* tools. Forms: ${forms.map(f => `"${f.name}": ${f.title}`).join('; ')}.`
    .slice(0, MAX_DESCRIPTION)
  const text = body.trim()
  return { name: 'form', description, body: text, digest: digestOf(text), tools }
}

/** An attached resource as served: its uri, content and the manifest's digest and size. */
export interface SkillResourceFile {
  uri: string
  mimeType: string
  text: string
  digest: string
  size: number
}

export interface SkillFile {
  uri: string
  frontmatter: { name: string, description: string, metadata?: { tools?: string, activation?: 'always' | 'opt-in' } }
  text: string
  /** `sha256:` + 64 lowercase hex over `text`'s UTF-8 bytes */
  digest: string
  size: number
  /** the skill's attached resources, after SKILL.md */
  resources: SkillResourceFile[]
}

/** The SKILL.md a host reads through `resources/read`, with the entry fields `skills/list` publishes. */
export function renderSkillFile (skill: Skill): SkillFile {
  // `metadata.tools` (Agent Skills' string map): which tools the procedure drives, so a host can hide a
  // skill whose tools a caller filtered out without reading its body.
  const tools = skill.tools?.length ? skill.tools.join(' ') : undefined
  // `metadata.activation`: `opt-in` skills are offered by a consumer only on request; absent is read as `always`.
  const metadata = tools || skill.activation ? { ...(tools ? { tools } : {}), ...(skill.activation ? { activation: skill.activation } : {}) } : undefined
  const frontmatter = { name: skill.name, description: skill.description, ...(metadata ? { metadata } : {}) }
  const metadataYaml = metadata ? `metadata:\n${tools ? `  tools: ${JSON.stringify(tools)}\n` : ''}${skill.activation ? `  activation: ${JSON.stringify(skill.activation)}\n` : ''}` : ''
  // JSON.stringify yields a valid double-quoted YAML scalar; the name needs no quoting by its pattern.
  const text = `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n${metadataYaml}---\n\n${skill.body}\n`
  const bytes = Buffer.from(text, 'utf8')
  // A file at SKILL.md would shadow the skill itself, a repeated path its first file: both dropped.
  const seen = new Set<string>(['SKILL.md'])
  const attached = (skill.resources ?? []).filter(r => {
    if (seen.has(r.path)) return false
    seen.add(r.path)
    return true
  })
  return {
    uri: skillUri(skill),
    frontmatter,
    text,
    digest: digestOf(text),
    size: bytes.length,
    resources: attached.map(r => ({
      uri: `skill://${skill.name}/${r.path}`,
      mimeType: r.mimeType,
      text: r.text,
      digest: digestOf(r.text),
      size: Buffer.byteLength(r.text, 'utf8')
    }))
  }
}
