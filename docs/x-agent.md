# The `x-agent` vocabulary

`x-agent` is an OpenAPI 3.x extension. It says which operations become MCP tools, what they are
called, and how their input and output are shaped for an agent. Its own JSON schema validates it
before anything is built: an unknown key or a wrong shape fails `load` with the JSON path of the
offence (see [Loading](#loading) for the lenient levels).

Examples below use an articles API with the scopes `articles:read`, `articles:write` and
`articles:admin`.

## Localized text

An agent-facing string is a plain string or a locale map: `{ en: Publish the article., fr: … }`.
`load({ locale })` picks the requested locale, else `en`, else the first one declared.

## Where `x-agent` goes

| Place | Controls |
| --- | --- |
| Document root | `skills` |
| `tags[]` entry | `guide`: an instructions section about the tag's tools |
| Operation | whether it is a tool, and everything about it |
| Parameter definition | the same overrides as an operation's `params`, shareable through `$ref` |
| Schema property | `hint` and `exclude`, for rendering responses |

## Root

```yaml
x-agent:
  skills:
    - name: publishing
      description: How to publish an article. Use it before calling publish_article.
      href: agents/skills/publishing.md
      tools: [update_article, publish_article]
      activation: opt-in
```

`skills` are Agent Skills. `description` (localized, at most 1024 characters) is always shown: in
the MCP instructions, or in `skills/list` for a client that lists skills itself. The body is read on demand as `skill://<name>/SKILL.md`: inline in `body`,
or a markdown file linked by `href` (localized; relative to the URL the document was fetched from,
or to `servers[0].url`). `href` and `body` exclude each other; with neither, the description is
the body, and a linked file's frontmatter is ignored. `tools` adds a `Tools:` line; a skill keeps
only the tools that were built, and goes when none was (or when `toolsForScopes` keeps none). `activation` (`always` | `opt-in`) is carried as the skill's `metadata.activation`, in its SKILL.md and
its `skills/list` entry: a consumer offers an `opt-in` skill only on request. Absent means `always` for consumers;
openapi-mcp adds no default. `name` follows the Agent Skills
format: `^[a-z0-9]+(-[a-z0-9]+)*$`, at most 64 characters.

A caller may append skills of its own to the `ToolSet` it hands to the adapter. Such a `Skill` can carry
`resources` (`{ path, mimeType, text }`), text files served at `skill://<name>/<path>` and listed after
`SKILL.md` in the skill's `skills/list` entry with their `digest` and `size`. They are not part of `resources/list`:
a host discovers them through the skills extension (`skills/list`, `skills/get`), then reads them with `resources/read`.
A `path` is relative to the skill and `/`-separated (`templates/page.json`); a file at `SKILL.md` and a repeated path
are dropped. A document's skills have none.

## Tags

```yaml
tags:
  - name: Articles
    x-agent:
      guide: Articles are drafts until published. Read one before editing it.
```

`guide` is a section of the MCP instructions, titled with the tag's name. It is emitted when an
operation carrying the tag became a tool, and kept by `toolsForScopes` while one of those tools is.

## Operation

The presence of `x-agent` on an operation is what makes it a tool.

| Field | Type | Notes |
| --- | --- | --- |
| `name` | string | Tool name, `^[a-z0-9_]+$`. Default: snake_case `operationId`. |
| `title` | localized | Tool title. |
| `description` | localized | Tool description. Default: `summary` and `description`, else `operationId`. |
| `examples` | object[] | Input examples, passed through. |
| `annotations` | object | MCP hints: `readOnlyHint` (default for GET and HEAD), `destructiveHint` (default for DELETE), `idempotentHint`, `openWorldHint`. |
| `params` | map | [Parameter overrides](#parameter-overrides), by API parameter name. |
| `fixed` | object | Query values sent on every call and never exposed. |
| `body`, `bodyFields`, `bodyRequired` | | See [Request bodies](#request-bodies). |
| `response` | object | See [Responses](#responses). |
| `labels` | map | [Checked labels](#checked-labels), by the tool input whose id they check. |
| `before`, `live` | read | A PUT or PATCH's [change preview](#change-previews): how the state it changes, and the live version of a draft, are read. |
| `editor` | `true` or object | Form tools instead of one tool: see [editor tool groups](./editor-tool-groups.md). |
| `security` | requirement[] | Narrows the operation's security for this tool: see [Security](#security). |

### Views

`x-agent` may be an array of views, each a complete annotation producing a tool of its own. Use
it when one operation does things of different criticality depending on its payload:

```yaml
patch:
  operationId: patchArticle
  security: [{ oauth2: [articles:write] }, { oauth2: [articles:admin] }]
  x-agent:
    - { name: update_article, bodyFields: [title, body] }
    - { name: publish_article, bodyFields: [published], security: [{ oauth2: [articles:admin] }] }
```

Every view needs a `name`, unique within the array. `editor.readOperation` and
`editor.schemaOperation` name the raw operation, not its views.

### Security

A tool carries its operation's `security`, else the document's root `security`, else none. An
entry's `security` (OpenAPI's shape) replaces it for that tool, and can only narrow it: each
alternative must be one the operation declares (in any key or scope order), and `security: []`
is accepted only on an operation that is already public. Above, an `articles:write` token is
offered `update_article` and not `publish_article`, which the API would refuse it. A widening
alternative is refused like any invalid annotation:
`publish_article: x-agent security alternative {"oauth2":["articles:read"]} is not in the operation's security`.

`toolsForScopes` reads this: see the README. Security only chooses which tools a token is offered;
the API still authorizes every call.

### Parameter overrides

```yaml
params:
  q: { name: query, description: Full-text search. }
  size: { maximum: 100, default: 12 }
  debug: { exclude: true }
```

| Field | Effect |
| --- | --- |
| `name` | Tool-facing name, `^[a-zA-Z_][a-zA-Z0-9_]*$`. |
| `description` | Replaces the inherited description. |
| `exclude` | Drops the parameter from the tool. |
| `default`, `maximum`, `enum` | Refine the schema; on an array parameter they apply to its items. |
| `required` | Makes the parameter required. |

The same object may sit on the parameter definition; the operation's `params` entry wins per key.
A parameter that is excluded, `fixed` or the `response.selectParam` is not in the input schema.

### Request bodies

A tool sends one body the operation declares: `application/json` first, then
`multipart/form-data`, then a raw body of another media type (`text/csv`…), which is a file.
Other `+json` and form-urlencoded bodies are not sent. Multipart file parts and raw bodies are
[file inputs](#file-inputs).

- `body: flat` (default): an object body's properties are merged into the input schema; a name
  colliding with a parameter gets a `__body` suffix. A non-object JSON body is one `body` property.
- `body: compact`: one `body` property described by a compact listing (name, required, type,
  allowed values, short description), for a schema too large to put in a tool definition. The
  real schema validates the body before the request. JSON bodies only.
- `bodyFields`: an allow-list of body properties. The schema is pruned before the flat or compact
  choice, and any other property is refused. A property added to the API later is offered by no
  tool until an annotation names it.
- `bodyRequired`: properties this tool requires on top of the schema's, each one the tool offers.
  For an operation serving several purposes through one body: a view creating an article from a
  file requires the file part the operation declares optional, so the tool disappears with the
  file store rather than lose its file.

`bodyFields` and `bodyRequired` need an object body with declared properties, and do not apply to
an editor group.

The parameter and body schemas of a tool are in its locale: each json-layout `x-i18n-<key>`
annotation (`x-i18n-title: { fr: … }`) replaces `<key>` with its translation, the original kept
when the locale has none, and the annotations are dropped. json-layout's display annotations
(`layout`, `oneOfLayout`, `patternPropertiesLayout`) are dropped too. The document keeps them all, for the readers that render
forms and translate per viewer (an editor group reads its form schema from the document).

### Responses

```yaml
response:
  rows: /results
  concise: [id, title, updatedAt]
  detailed: [id, title, summary, updatedAt]
  selectParam: select
  hints: /meta/hints
```

| Field | Effect |
| --- | --- |
| `rows` | Top-level key of the array of rows, as a pointer (`/results`), rendered as a markdown table. |
| `concise` | Fields of the default `response_format: concise`. |
| `detailed` | `true` (every field) or a field list, for `response_format: detailed`. With `concise`, generates the `response_format` parameter. |
| `selectParam` | The API's own projection parameter: a `fields` parameter is generated, its enum read from the response schema, which must declare properties. |
| `hints` | Pointer, through object keys, to a list of strings the API returns as advice, shown as `> Hint:` lines after the rest. |
| `file` | `true`: the response is a file, returned as a link. GET only, alone. See [File outputs](#file-outputs). |

A response is projected on the caller's `fields`, else its `response_format`, else `concise`, else
nothing. The `structuredContent` (when `structuredContent: true`) is projected the same way, with
`exclude` applied, but not truncated: a client may hand it to the model instead of the text, so it
never carries more fields than the text. Strings are truncated (`maxStringLength`), except URLs and lists of URLs. An operation whose 2xx response
offers `text/markdown` is asked for it, and the body is passed through as is.

### Schema properties

On a response schema property, `hint` is a localized note shown next to the field, and
`exclude: true` drops the property at every depth, from rendering and from `fields` enums.

## Checked labels

A write that names its target by an opaque id (`b51fe79c-…`) says nothing about what it acts on to
whoever sees only its arguments: a person approving the call, an automatic reviewer. `labels`
gives an id input a second input carrying the target's label, which the tool checks against the
API before the call:

```yaml
patch:
  operationId: patchPage
  x-agent:
    name: attach_page_to_portals
    bodyFields: [portals]
    labels:
      id: { name: pageTitle, operation: getPage, field: /title }
      portals: { name: portalTitles, operation: getPortal, field: /title }
```

| Field | Notes |
| --- | --- |
| key | The tool input holding the id: a parameter or a body property, by its tool-facing name; a string, or a list of strings. |
| `name` | The label input added beside it: a string, or for a list of ids a list of labels in the same order. |
| `operation` | `operationId` of a GET reading one resource, with one path parameter (given the id) and no other required parameter. |
| `field` | JSON pointer to the label, a string, in that GET's response. |
| `description` | Replaces the generated description of the label input. |

The label input is required with its id input, or whenever the id is given (`dependentRequired`).
Before the call, files included, the tool reads each id's resource with the call's own context
and compares the label, whitespace collapsed. A mismatch, an id it cannot read, or a list of
labels of another length refuses the call with nothing sent, saying what the id names. What
reaches the API is the call without the labels.

The label input carries `x-checked: { against, field }` in the tool's input schema, so a reader
of the call (an approval card, a reviewer) can show the label as a fact the server checked
rather than as text the model wrote. The read and the write are two requests: a rename in
between is not caught. The check makes a call say what it acts on; it does not replace a
version precondition.

Not on an editor group: its form tools check their own targets (json-layout's `item` and
`suggestionTitle` arguments). An editor operation declares how its document's name is read with
`editor.label` instead, for the change preview (see [editor tool groups](./editor-tool-groups.md#change-preview)).
A plain write's change preview reads its target's label from its own `labels` (below).

## Change previews

A client that gates a write behind an approval, a person or an automatic reviewer, sees only the
write's arguments, not what they would do. A document with covered writes has one more tool,
`preview_change` (`readOnlyHint: true`), taking `{ tool, arguments }`: the call as the write tool
would get it. It answers what the call would change and changes nothing. Each covered write carries
`_meta: { "data-fair/preview": { "tool": "preview_change" } }` in `tools/list`: that marker is how a
client knows a write has a preview, and which tool gives it. The tool is offered to a token for the
writes its scopes grant, and runs with the call's context: it reads nothing the write's caller could not.

Two kinds of write are covered. The form tools of an [editor group](./editor-tool-groups.md#change-preview)
need no declaration. A plain PUT or PATCH declares how the state it changes is read:

```yaml
put:
  operationId: putPage
  x-agent:
    name: update_page
    labels: { id: { name: pageTitle, operation: getPage, field: /title } }
    before: { operation: getPageDraft }
    live: { operation: getPage, body: /content }
```

| Field | Notes |
| --- | --- |
| `before.operation` | `operationId` of a GET whose response (at `field`) the request body replaces (PUT) or merges into (PATCH). It may ask only for path parameters the write has, matched by name. |
| `before.field` | JSON pointer in that response; absent, the whole response. Must be in the declared response schema. |
| `schemaOperation` | Optional, on `before` or `after`: a GET answering the JSON schema of the values read, when the response schema holds only a placeholder (a large form kept out of the tools). The preview of a call declaring `after` diffs with it, its `readOnly` fields (a rendered `_html`) left out. |
| `live` | Optional, needs `before`: a GET reading the live version of what the write saves a draft of; same `operation` and `field`. |
| `live.body` | JSON pointer in the document the write leaves; the part compared with the live read. Absent, all of it. |
| `after` | For a call that sends no document (a publish, a draft cancel): a GET reading the state the call leaves; same `operation` and `field`. The call turns what `before` reads into what `after` reads, e.g. a publish: `before: { operation: getPage, field: /config }`, `after: { operation: getPage, field: /draftConfig }`. Needs `before`, any write method, not with `live`. |

`before` alone only goes on a PUT or a PATCH with a JSON body (with `after`, on any write), and everything is checked at load, like
`labels`. Only a PATCH that is a plain top-level merge declares `before`: the preview merges the body's
top-level keys into the state read, as the API documents. A PUT may send a whole list (a permissions
list): its preview counts the entries added and removed, so the entries sent back unchanged are not
read as new. The target's label is the read of the write's
`labels` entry whose target is a path parameter (the first one), never the label input of the call.

What "before" and "after" are: the state the call's effect is measured against, and the state it leaves.

| Call | Before | After |
| --- | --- | --- |
| form write that does not save | session data | session data with the call applied |
| form write with `save: true`, `form_saveForm` | last server copy | session data with the call applied |
| `form_reloadForm` | session data | a fresh read of the document |
| plain PUT | the `before` read | the request body as the tool builds it |
| plain PATCH | the `before` read | the `before` read with the body's top-level keys replaced |
| a call declaring `after` | the `before` read | the `after` read, at the time of the preview |

The arguments are validated and coerced by the code of the write tool, and the body is the one its
request builder makes (after `bodyFields` and `fixed`): an invalid call is an `isError` result, and
nothing is sent. Both sides are restricted to the properties of the request body's schema, so a field
the read returns and the body cannot carry (an id, a date) is not a removal.

The result is `structuredContent` (`ChangePreview`, `src/preview/types.ts`) and a short text:

- `target`: `title` (the operation's title), `label` (the target's name, read from the API),
  `draft: true` when `live` is declared, `destructive: true` for a form whose write operation declares
  `destructiveHint` (a form over a live document: saving publishes), so a client can gate its save as that operation;
- `summary`: `fields` (changed, added, removed counts), `lines` (added, removed, unchanged), `noChange`,
  `persists` (the call may store its change: `true` for a plain write and a form call that saves or
  asks to; `false` only for a form call that cannot store in any session state, changing only the
  caller's form session; the text then says "the call changes only the form session, nothing is
  stored". No `persists`, a failed or absent preview, means the call is reviewed as a storing one),
  `equalsLive` when `live` is declared (the result equals the live version, `readOnly` fields aside),
  `unsavedIncluded` when a form's save carries earlier unsaved edits, `defaultsStored`
  (`{ count, paths }`, at most 10 JSON pointers) when a persisting form call stores schema defaults
  the stored document lacks, which `changes` does not show (see the form's hidden load changes);
  its paths are read at the indexes of the document after the call, so a call that moves list
  items lists a default at the item's new index;
- `changes`: per JSON pointer, with the field's schema title, in one of three kinds: `text` (a line
  diff, for a string with a newline or longer than 200 characters), `items` (an array: added and
  removed items, matched by equality; two items at the same place carrying the same `uuid`, `id` or `_id` are
  one item edited, its keys' changes listed; items too large to show whole within the cap are each given as a
  one-line outline instead: their `type`, the head of their texts, every link they hold, nested items included) and `value` (old and new, no `before` for an addition, no
  `after` for a removal). `readOnly` schema fields are left out, so a contract must mark a field `readOnly` only when the API ignores or recomputes a value the client sends: a client-writable field marked `readOnly` would hide its write from the reviewer. Under a `oneOf` / `anyOf`, a field's
  title is the one of the branch its value matches: the branch whose `const` properties it carries
  (a discriminating `type`), else the first it validates against. When none matches, or a branch
  cannot be compiled (a reference outside the root's `$defs` / `definitions`), the titles of all
  the branches are merged, the first found wins. A blank title counts as none: a later one (`$ref`,
  `allOf`) wins, else the change has no title and the path says what changed;
- `cut`: the list or one of its entries was capped (1500 characters per change, 6000 for the list;
  the counts still cover everything);
- `revision` (form previews only): an opaque token of the form session's state the preview was
  computed on. A client that approves the call sends it back in the request's
  `_meta["data-fair/preview-revision"]` (a string; anything else is ignored); a call that can store
  then refuses, nothing applied, when the session changed since (see
  [editor tool groups](./editor-tool-groups.md#change-preview)).

What a preview never does: send a request other than a GET, change a session, or take text from the
call's arguments for a fact (the label is read). A preview that fails neither blocks nor allows the
call. A failed `label` or `live` read leaves its field out of the result; a failed `before` read, or a
call the write tool would refuse, is an `isError` result, since the change cannot be stated. Reads
naming the same operation with the same parameters (`label`, `before`, `live`) are one request.

For a plain write, the preview and the write are two requests: a change made by someone else
between them is not seen, as with checked labels, and the preview informs an approval without being
a precondition on the write. For a form call it is one: a call that can store, sent back with the
preview's `revision`, is refused when the session changed since (see
[editor tool groups](./editor-tool-groups.md#change-preview)).

## Loading

```ts
const toolSet = await load(docOrUrl, {
  fetch,                // upstream requests, the document and skill bodies (default: globalThis.fetch)
  locale: 'en',
  baseUrl,              // default: servers[0].url
  documentUrl,          // base of relative skill links for a document passed as an object
  skillBodies,          // (url) => { text } | { error }: how linked skill bodies are read
  structuredContent: false,
  maxStringLength: 500, // rendered strings
  maxErrorLength: 4000, // HTTP error bodies
  lint: 'error',        // 'error' | 'warn' | 'off'
  files: { urlPrefixes, maxSize, timeout }, // see File inputs
  prepareEditorSchema,  // (schema) => schema: see editor tool groups
  formSessions          // createFormSessions(): the form sessions, shared by the rebuilds of one document
})
```

`load` validates the vocabulary, inlines the refs the document resolves itself, checks every
annotation, then builds the tools. A ref resolves against the nearest embedded schema with an
`$id`, then the document root; `<uri>#/…` resolves against the schema declaring that `$id`. A ref
it cannot resolve reads as `{}` and is listed on the console, except under a `security` list,
where `{}` would be public: there the operation is refused.

A finding attributable to one operation (its annotation, its parameters, its request and response
schemas, the tool it would build) depends on `lint`:

- `'error'` (default) fails the document;
- `'warn'` leaves the operation out, with all its views, and prints why;
- `'off'` leaves it out silently.

A skill stops listing the tools left out. Findings elsewhere (root, tags, path-level parameters,
shared schemas, two tools with one name) fail the document at every level. Authoring and CI run with
`lint: 'error'`.

A key this version does not know is not a finding under `'warn'` and `'off'`: it is ignored, at any
depth of any `x-agent` (root, tags, operations, parameters, schema properties), and `'warn'` lists
the ignored keys once. A server can then read a document annotated for a newer version, and keep
what it understands, without the document's producer filtering for it. The known keys are checked
as before, and a bad value still leaves its operation out. The caller's document is not changed.

This makes a rule for the vocabulary itself: a new key must be safe to ignore. It may add
information (a preview, a label, a description) but never narrow who may call a tool or what the
tool sends. An ignored narrowing would widen the tool on an older server. Such a restriction goes
in a key every version knows (`security`, `params`, `fixed`, `bodyFields`), or ships to the servers
before any document uses it.

`lint` also checks the descriptions an annotation authored against their schema, since an agent
follows the description and the schema refuses what disagrees: a quoted scalar example for an array
parameter, "comma-separated" for an array parameter, a quoted value outside the enum. `'error'`
refuses the tool set listing every finding, `'warn'` prints them, `'off'` skips the check.

## Files

A tool takes a file as a URL and returns one as a link: file bytes never pass through the model or
the MCP protocol.

### File inputs

File inputs are indirect uploads: the caller puts the file in its store, signs a short-lived GET
URL, and passes it; the server fetches it and streams it to the API. They are detected from the
document, with nothing to annotate:

- a multipart part with `format: binary`, or a `contentMediaType` without `contentEncoding`;
- a raw body: one input named `file` (`file__body` on a collision).

A part that is a list of files is not offered (an input carries one URL). Each file input is:

```json
{ "type": "string", "format": "uri", "description": "…", "x-mcp-file": { "accept": ["text/csv"], "maxSize": 104857600 } }
```

`accept` comes from the part's `encoding.<part>.contentType`, its `contentMediaType` or the raw
body's media types (`application/octet-stream` is left out). `x-mcp-file` is the keyword of the
MCP file input proposals (SEP-2356, SEP-2631); `contentMediaType` would say the string is the
bytes.

`files.urlPrefixes` names the store (its endpoint and bucket path). Without a prefix, file inputs
are off: optional file parts disappear, and a tool needing a file is not offered. At execution:

- **Only the store.** A URL is fetched when, normalized, it starts with a prefix at a boundary
  (`…/bucket` admits `…/bucket/a.csv`, never `…/bucket-evil/a.csv`). Anything else is refused
  before connecting.
- **No credentials.** A plain GET, without the call's context: a presigned URL authorizes itself.
  Behind a credential-injecting proxy, keep the store in `NO_PROXY`.
- **No redirect, no encoding.** A 3xx is an error. A `Content-Encoding` other than `identity` is
  refused: those bytes are not the file.
- **Bounds.** `files.maxSize` (100 MiB) is checked against `Content-Length` before reading, and the
  bytes read must match it. `files.timeout` (300 s) runs to the last byte.
- **Exact length.** The upload is streamed with its `Content-Length`, never chunked, so a source
  without `Content-Length` is refused.
- **Name.** The URL's last path segment, decoded, extension included.
- **Multipart.** Fields first, then files. An object or array field is sent as JSON, a scalar as its
  string. A file part's `Content-Type` is the source's, else the first accepted type.
- **Errors** name the input and the URL without its query string, which may carry a signature.

### File outputs

`response: { file: true }` on a GET says its response is a file. A parameter choosing the format is
pinned with `fixed`:

```yaml
get:
  operationId: exportArticle
  x-agent: { name: export_article, fixed: { format: pdf }, response: { file: true } }
```

The tool sends no request: it builds the URL a call would use and returns a `resource_link`, with
a text block for clients that ignore links. The client fetches it with its own credentials.

- `mimeType`: the declared response media type; among several, the one a `format` query value
  names by extension; else none.
- `name`: the last path parameter's value and the segments after it
  (`/articles/{id}/export` → `<id>-export`), with the extension of `mimeType` when it has none.

A file output cannot carry header parameters: exclude them.

### Image and verbatim text outputs

`response: { image: '/image', text: '/text' }` on an operation whose JSON body carries a base64
image and a preformatted report:

```yaml
x-agent: { name: preview_page, response: { image: /image, text: /text } }
```

- `image`: pointer, through object keys, to an object with string properties `data` (base64) and
  `mediaType`. It must resolve in the 2xx response schema. The tool result gets an MCP `image`
  part (`{ type: 'image', data, mimeType }`) after the text part; the base64 is in neither the
  text nor `structuredContent`, nor the output schema.
- `text`: pointer to a string property. The result text is that string verbatim, instead of the
  rendered body; `structuredContent` is the body without the image and the text. Without `text`,
  the text is the usual rendering of the body minus the image.

Neither combines with `file`.

## Not in the vocabulary

Templates, hooks, executable composition and codegen. `x-agent` describes an API to an agent and
never changes what the API does: a tool may refuse a call before it reaches the API (a checked
label that is not its id's), never alter one. An annotation names another operation only for an
editor group, which has to say where its document and schema come from, and for a checked label,
which has to say where the label is read.
