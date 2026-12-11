export type JsonSchema = Record<string, any>
export type Localized = string | Record<string, string>

export interface ToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

/** An OpenAPI security requirement: scheme name → scopes. `{}` is the public alternative. */
export type SecurityRequirement = Record<string, string[]>

export interface AgentParamOverride {
  name?: string
  description?: Localized
  exclude?: boolean
  default?: unknown
  maximum?: number
  enum?: unknown[]
  required?: boolean
}

export interface AgentResponse {
  rows?: string
  concise?: string[]
  detailed?: true | string[]
  selectParam?: string
  /** JSON pointer to a list of strings the API returns as advice: shown as hints after the rest */
  hints?: string
  /**
   * The response is a file: the tool performs no request and returns a link to it (an MCP
   * `resource_link`) built from its arguments. GET only; excludes every rendering key.
   */
  file?: true
  /**
   * JSON pointer to an `{ data, mediaType }` object holding a base64 image: the tool returns it
   * as an MCP image part and keeps it out of the text and the structured content.
   */
  image?: string
  /** JSON pointer to a string returned verbatim as the result text, in place of the rendered body */
  text?: string
}

export interface AgentOperation {
  name?: string
  title?: Localized
  description?: Localized
  examples?: Record<string, unknown>[]
  annotations?: ToolAnnotations
  params?: Record<string, AgentParamOverride>
  fixed?: Record<string, unknown>
  /**
   * How a JSON request body reaches the tool's input schema. 'flat' (the default) merges
   * its properties at top level. 'compact' exposes a single `body` property described by a
   * compact listing, and validates the real schema at execution — for bodies whose schema
   * is too large to put in a tool definition.
   */
  body?: 'flat' | 'compact'
  /**
   * Allow-list of request body properties this tool offers. The body schema is pruned to them
   * before `body` mode applies, and extra properties are refused: a field added to the API
   * later is exposed nowhere until an annotation places it.
   */
  bodyFields?: string[]
  /**
   * Body properties this tool requires, on top of those the schema requires. Each must be one
   * the tool offers (in `bodyFields` when present). For an operation serving several purposes
   * through one body, where the tool is about one of them: a required file part also makes the
   * tool unavailable when no file store is configured.
   */
  bodyRequired?: string[]
  response?: AgentResponse
  /**
   * Checked labels, by the tool input they check (a parameter or a body property, by its tool-facing
   * name): each adds an input carrying the label of what that id names, read before the call and
   * compared, the call refused on a mismatch. See docs/x-agent.md#checked-labels.
   */
  labels?: Record<string, AgentLabel>
  editor?: true | AgentEditor
  /**
   * How the current state of what a PUT or PATCH writes is read, so `preview_change` can say what
   * a call would change: a GET whose path parameters the write supplies. See docs/x-agent.md#change-previews.
   */
  before?: AgentRead
  /**
   * How the live version is read, when the write saves a draft of it (needs `before`): `body` is
   * the JSON pointer, in the written document, of the part compared with the live read (absent: all of it).
   */
  live?: AgentRead & { body?: string }
  /**
   * For a call that sends no document (a publish, a draft cancel): how the state it leaves is read. The call turns
   * what `before` reads into what this reads (needs `before`, goes without `live`).
   */
  after?: AgentRead
  /**
   * The tool's security, narrowing the operation's: each alternative must be one the
   * operation (or the document root) declares. For a view whose purpose needs more than
   * the operation's weakest alternative, so a token that cannot use it is not offered it.
   */
  security?: SecurityRequirement[]
}

/**
 * An operation's `x-agent`: one tool, or several views of the operation, each its own tool —
 * a PATCH whose fields serve different purposes is offered as one tool per purpose.
 */
export type AgentOperationAnnotation = AgentOperation | AgentOperation[]

/**
 * A label checked against what an id input names: the input `name` carries it, `operation` (a GET
 * with one path parameter, the id) reads the resource, `field` points to the label in its response.
 */
export interface AgentLabel {
  name: string
  operation: string
  field: string
  description?: Localized
}

/** Names the operations a json-layout editor group reads its schema and document from. */
export interface AgentEditor {
  /** operationId whose response body IS the request body's JSON Schema; absent means the declared one */
  schemaOperation?: string
  /** fixed parameter values for that operation */
  schemaParams?: Record<string, unknown>
  /** operationId that loads the document being edited; absent means a create */
  readOperation?: string
  /** fixed parameter values for that operation: the view of the document its form edits, when the API enriches it otherwise */
  readParams?: Record<string, unknown>
  /** how the name of the document being edited is read, a string: shown by a change preview */
  label?: AgentRead
  /** how the live version of the document is read, when the form edits a draft of it */
  live?: AgentRead
}

/**
 * A read of the target of a write: `operation`, a GET whose path parameters the write supplies,
 * and `field`, a JSON pointer into its response (absent: the whole response).
 */
export interface AgentRead {
  operation: string
  field?: string
  /**
   * A GET answering the JSON schema of the value read, when the document's response schema only holds a placeholder
   * (a large form kept out of the tools): a change preview diffs with it, its readOnly fields left out.
   */
  schemaOperation?: string
}

/**
 * A skill in the Agent Skills sense: `description` is what an agent reads to decide whether the
 * skill applies (always shown, at most 1024 characters); the body is read on demand, inline in
 * `body` or linked by `href` (relative to the document's URL). Neither: the description is the body.
 */
export interface AgentSkill {
  name: string
  description: Localized
  href?: Localized
  body?: Localized
  tools?: string[]
  /** `opt-in`: a consumer offers the skill only on request; absent means `always` */
  activation?: 'always' | 'opt-in'
}

export interface AgentRoot {
  skills?: AgentSkill[]
}

export interface AgentTag {
  guide?: Localized
}

export interface AgentProperty {
  hint?: Localized
  exclude?: boolean
}

export interface ResolvedParam {
  /** name in the HTTP API */
  name: string
  in: 'path' | 'query' | 'header'
  required: boolean
  schema: JsonSchema
  description?: string
  style?: string
  explode?: boolean
  agent: AgentParamOverride
}

/**
 * The request body a tool sends, chosen among those an operation declares: `application/json`
 * first, then `multipart/form-data`, then a raw body that is the bytes of one file (`text/csv`,
 * ndjson…). A JSON tool therefore stays what it was when an operation also accepts uploads.
 */
export interface ResolvedBody {
  kind: 'json' | 'multipart' | 'file'
  /** the declared schema; `{}` for a raw file body */
  schema: JsonSchema
  required: boolean
  /** multipart: the media types a part declares in `encoding.<part>.contentType` (a comma-separated list) */
  encoding?: Record<string, string[]>
  /** file: the raw media types the operation declares, in document order */
  mediaTypes?: string[]
}

export interface ResolvedOperation {
  operationId: string
  method: string
  path: string
  tags: string[]
  summary?: string
  description?: string
  params: ResolvedParam[]
  requestBody?: ResolvedBody
  /** JSON schema of the 2xx application/json response, if any */
  responseSchema?: JsonSchema
  /** media types declared for the 2xx response, in document order */
  responseMediaTypes: string[]
  agent: AgentOperation
  /** final tool name (x-agent name, else snake_case operationId) */
  toolName: string
  /** effective security: the x-agent entry's, else the operation's, else the document's; absent when none declares one */
  security?: SecurityRequirement[]
}

/** An MCP `resource_link`: a file the client fetches itself (MCP 2026-07-28, tool results). */
export interface ResourceLink {
  uri: string
  name: string
  mimeType?: string
}

export interface ToolResult {
  text: string
  structuredContent?: unknown
  isError?: boolean
  /** a file returned by reference (`response.file`); `text` then describes it */
  resourceLink?: ResourceLink
  /** an image returned inline (`response.image`), after the text */
  image?: { data: string, mimeType: string }
}

/**
 * What a single call carries. The library never produces one: a server derives it from
 * the request it is serving (cookies, an API key, a caller key); on stdio there is none and
 * identity is the environment.
 */
export interface CallContext {
  /** wins over the load-time fetch for this call */
  fetch?: typeof fetch
  /** merged into the upstream request; overrides a header already present */
  headers?: Record<string, string>
  signal?: AbortSignal
  /** opaque caller key partitioning stateful tool groups (editor sessions) */
  identity?: string
  /** the `_meta` of the MCP request carrying the call, as the client sent it */
  meta?: Record<string, unknown>
}

export interface Tool {
  name: string
  title?: string
  description: string
  inputSchema: JsonSchema
  outputSchema?: JsonSchema
  annotations: ToolAnnotations
  examples?: Record<string, unknown>[]
  /** the security of the operation behind the tool (see ResolvedOperation.security) */
  security?: SecurityRequirement[]
  /**
   * The tool as offered to a token holding these scopes, or none: set on a tool serving several
   * operations of different security (an editor group), which `toolsForScopes` calls instead of
   * reading `security`.
   */
  forScopes?: (scopes: string[]) => Tool | undefined
  /** published as the tool's MCP `_meta`, beside the examples */
  meta?: Record<string, unknown>
  execute (params: Record<string, unknown>, ctx?: CallContext): Promise<ToolResult>
}

/** A text file attached to a skill, served at `skill://<name>/<path>`. */
export interface SkillResource {
  /** relative to the skill's root, `/`-separated, e.g. `templates/page.json` */
  path: string
  mimeType: string
  text: string
}

/** A resolved skill, served as the `skill://<name>/SKILL.md` resource and listed in the instructions. */
export interface Skill {
  name: string
  /** what the skill is for and when to use it — the SKILL.md frontmatter description */
  description: string
  /** the markdown body, plus a `Tools:` line when the skill lists tools; empty when `error` is set */
  body: string
  /** `sha256:` over `body` */
  digest: string
  /** why a linked body could not be read; the skill stays listed and its resource read reports it */
  error?: string
  tools?: string[]
  /** `opt-in`: a consumer offers the skill only on request; absent means `always` (never defaulted here) */
  activation?: 'always' | 'opt-in'
  /** files served next to SKILL.md; a caller appends them, the document's skills have none */
  resources?: SkillResource[]
}

/** Reads a linked skill body; never throws. */
export type SkillBodyFetcher = (url: string) => Promise<{ text: string } | { error: string }>

/** A tag's `x-agent.guide`: a section of the instructions, kept while one of its tools is. */
export interface Guide {
  /** the tag's name */
  name: string
  text: string
  tools: string[]
}

export interface ToolSet {
  tools: Tool[]
  skills: Skill[]
  guides: Guide[]
}
