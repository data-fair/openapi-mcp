# Editor tool groups

`x-agent.editor` on a write operation makes it a form of the document's eight
[json-layout](https://github.com/json-layout/json-layout) form tools: one group per document, whatever
the number of editor operations, the form chosen per call. Instead of submitting a whole request body, the agent edits a form session: it reads
the form, sets fields, asks for suggestions, edits arrays, and saves once the document is valid.
Sessions, the save gate and the compiled-layout cache live in
[`@json-layout/agents`](https://www.npmjs.com/package/@json-layout/agents); this library adapts an
operation to it.

## Installation

`@json-layout/agents` is an optional peer dependency, imported only when a document has an editor
annotation:

```sh
npm install @json-layout/agents
```

## The annotation

```yaml
# PUT /collections/{id}/items/{itemId}
x-agent:
  name: item
  title: { en: Edit an item }
  editor:
    schemaOperation: readItemSchema
    schemaParams: { format: json-schema }
    readOperation: readItem
```

- `schemaOperation`: the operation whose response body is the JSON Schema of the request body.
  Absent (or `editor: true`), the schema is the declared request body.
- `schemaParams`: fixed parameter values for that operation.
- `readOperation`: the operation loading the current document. Absent, the session starts from
  `{}` with no request: a create.
- `readParams`: fixed parameter values for that operation. An API that enriches the document it
  serves (derived fields the form's schema does not declare) serves the form's view on one: otherwise
  the form drops them and every save's [change preview](#change-preview) shows them removed.
- `label: { operation, field? }`: how the name of the document is read, a string at the JSON pointer
  `field` of a GET's response (absent: the whole response). Shown by a [change preview](#change-preview);
  it adds no input to the form tools. (A plain write names its target with [`labels`](./x-agent.md#checked-labels).)
- `live: { operation, field? }`: how the live version of the document is read, when the form edits a
  draft of it. A change preview then says whether the result equals it. (A plain PUT or PATCH declares
  `before` and `live` itself: [change previews](./x-agent.md#change-previews).)

The write operation needs an `application/json` request body. A named operation must exist, and
may only ask for path parameters the write operation has, matched by name; `label` and `live` name a
GET, and their `field` must be in its declared response schema (a string, for `label`). All are
checked at load.

## The tools

The editor operations of a document share eight tools, named `form_` then the verb. Each takes
`form`, an enum of the operations' tool names (its description lists each with its title), the
path parameters of every form, merged by name, and the verb's own arguments. An editor operation's x-agent `description` goes to the skill's list of forms, not to the tools:

| Tool | Does |
| --- | --- |
| `form_describeState` | Every field's path, type, constraints, value and errors. Start here. |
| `form_getData` | The document, whole or one part by path. |
| `form_setFieldValue` | Sets one field. |
| `form_setData` | Sets several fields. |
| `form_getFieldSuggestions` | Accepted values of a field whose list is behind a request. |
| `form_editArray` | Adds or removes array items. |
| `form_saveForm` | Saves through the write operation; refused while the document is invalid. |
| `form_reloadForm` | Reloads, discarding local changes. |

A path parameter every form has is required; one only some forms have says which in its
description, and a call is refused when it misses one its form needs or passes one its form does
not take. A parameter's description is its x-agent override, else the document's. A name whose meaning differs per form gets one description per form (portals: `for "portal_config": Id of the portal; for "page_config": Id of the page.`), and differing
schemas an `anyOf`. A plain operation whose tool is named like a form tool fails the load.

The group is per loaded document, so a document merging several services' operations (data-fair's
platform document, whose tool names carry each service's prefix) has one group for all of them: the
tools stay `form_<verb>` and the forms take the merged tool names (`form: "portals_page_config"`),
and its skill is `form` too. Another skill named `form` beside it is a clash for whoever composes them.

Descriptions come from the package, with the form title taken out ("Describe the form: …"): the
form is the call's `form`, which an approval card shows among the arguments, and which the
package's own results name (`Saved "Brouillon de page"`). `describeState`, `getData` and
`getFieldSuggestions` are annotated `readOnlyHint: true`, the other five `false`. `openWorldHint`
merges the write operations' own: `true` when one form says so, `false` when all do, else unsaid
(open, by MCP's default). `annotations.title` is `<operation title> — <verb label>` while the tool
offers one form, `Formulaire — <verb label>` (`Form — …`) while it offers several (`FORM_VERB_LABELS`,
french when the locale is fr, english otherwise).

`security` is every form's alternatives, and each tool has a `forScopes` hook that `toolsForScopes`
calls instead: the tool comes back with `form` narrowed to the forms the scopes grant (and its title,
openWorldHint and path parameters recomputed from them), or not at all when none is granted. A call
naming a form outside the enum is refused.

The group publishes one skill, `form`: the package's fill-form guide, the list of forms with their
path parameters, and an `About <title> (form: "<name>")` section for each form whose declared schema
carries an `x-agent-guide`. Its tools are the eight, so it goes with them.

## Sessions

A session is keyed by the caller's `identity`, the form (its operation) and all its path parameter
values: one session per caller, form and document, resumed by any call with the same `form` and
parameters until `reloadForm`. A save sends the whole document (PUT or POST); a failed one comes back as an
`isError` result with the API's message.

Each load has its own sessions by default. A server that rebuilds the tools of one document when it
changes passes the same `formSessions: createFormSessions()` to every build: the edits an agent has
not saved yet survive the rebuild (a session keeps the operations, and the fetch, of the build that
opened it, so never share one between loads with different credentials). A session idle for 30
minutes (`ttlMs`) is dropped and closed, swept on a call at most once a minute, with no timer. The
first call on a form whose dropped session had unsaved edits starts with a line saying they were
lost and to redo them.

A schema fetched by `schemaOperation` is only known once a session opens, too late for the group's
skill: its `x-agent-guide` leads the first `form_describeState` answer of each session.

After a successful save, a response body that is the saved document goes back to the session as
the server's copy (`@json-layout/agents` ≥ 0.5): when the server changed fields (derived,
normalized, stamped), the form takes its copy and the save result names the changed JSON pointers
(`the server changed 2 field(s) while saving: /theme/colors/primary, …`, ten at most). When the
response has no body or is another resource (an acknowledgment, an envelope: fewer than half of
the top-level keys shared with what was sent), the form keeps what was sent and the result of a
document's save says to call `form_reloadForm` with its `form` to read what the server stored. A session that creates
records empties its form after each save either way.

## Change preview

A document with an editor group also has `preview_change` (`readOnlyHint: true`), for whoever
approves a call rather than for the agent making it: `{ tool, arguments }` answers what a call of
one of the five writes (`form_setFieldValue`, `form_setData`, `form_editArray`, `form_saveForm`,
`form_reloadForm`) would change, and changes nothing. Each write carries
`_meta: { "data-fair/preview": { "tool": "preview_change" } }` in `tools/list`.

The call is checked as the form tool checks it (`form`, path parameters), then run dry on the
caller's session (`@json-layout/agents` ≥ 1.0, `FormSession.preview`), which is opened if needed (a preview changes no document, but it may open the form
session, in memory on this process, as the real call or a read would).
A write that does not save is measured against the session's data; a write that saves, and
`form_saveForm`, against the last server copy, `summary.unsavedIncluded` saying (for both) that the
session held unsaved edits the save carries along; `form_reloadForm` against a fresh read of the document.
`summary.persists` is whether the call may store: `true` for `form_saveForm`, for a write that asks
to `save` (even one the session would not save at preview time: an invalid form, a save in flight,
since the real call decides again when it runs and a shared session may have changed by then) and
for every write of an auto-save session; `false` only for a write without `save` and for
`form_reloadForm`, which cannot store whatever the session's state.

A create form (an editor operation without `readOperation`; its session empties after each save)
has `target.creates: true` on every call. When the preview persists (a write that saves,
`form_saveForm`, an auto-save session), the text starts the target with `creates a new record:`
and the change is measured against the empty document, not the session's data: a save held for
review leaves the previous record's values in the session, which are not what the next save
overwrites. `summary.unsavedIncluded` and `summary.defaultsStored` are then left out (the defaults
the form fills appear in the changes as added paths). A create form's write that does not save is
still a diff of the session, with neither the text prefix nor the empty-document measure.

A save stores what was reviewed: a form preview carries `revision`, the session's state it was
computed on (`FormSession.revision`: unique to the session, changed by every write, reload and
completed save, not by a read or a preview). A form tool call whose MCP request carries
`_meta["data-fair/preview-revision"]` (a string; any other value is ignored) passes it to the
session: a call that can store (`save` asked, `form_saveForm`, any write of an auto-save session)
on a session whose revision is another is refused with nothing applied, `the form changed since
this call was reviewed; call it again`. A draft write runs whatever its revision, and a call
without one runs as before. The revision is not an argument: the model neither sees nor sets it.
A caller of `Tool.execute` outside MCP passes it as `ctx.meta`.

The result, its caps and what a preview never does are those of every [change preview](./x-agent.md#change-previews).
For a form, `target.title` is the form's title, `label` the `editor.label` read and `draft` is set
when `editor.live` is declared. The server copy a save is measured against, and the live read
`equalsLive` compares with, are taken as they are, with exactly two changes the form makes when it
loads a document hidden (`FormSession.normalizeAdditive`): a missing property it fills with its
schema's static default (a `default`, or the empty value of an always present property, and
objects built only from those), and an empty list it drops under a property of the schema.
Anything else the load adds, removes or rewrites (a default computed by an expression, a const, a
property the schema does not allow, a read-only one, an inactive branch's, an empty string, an
empty object, a null, an empty string replaced by a default) is a change, since the save replaces
the document with the form's copy. The hidden defaults are still written by a save: a persisting
preview lists them in `summary.defaultsStored` (`{ count, paths }`, the first 10 JSON pointers),
and its text says "the save also stores N default values the stored document lacks" (paths at the
indexes of the document after the call). The preview of `form_reloadForm` compares the session
with the form the reload builds from the reloaded copy (`FormSession.asLoaded`: every fill, computed
defaults and consts included, built synchronously as a load is, without waiting for list items
fetched afterwards), and its `equalsLive` fills the live read the same way: a reload that only
refills what the session already holds is no change. A call the form tool
would refuse, or that the session cannot preview, is an `isError` result. `preview_change` is offered to a token for the forms its scopes
grant, like the form tools.

## The schema

`load`'s `prepareEditorSchema(schema)` adapts a form schema before json-layout compiles it: a
declared body or a fetched one, given as a copy. By default the schema is used as is. Sessions with
the same schema operation, path parameters and `schemaParams` share one schema source: each session
fetches it when it opens, and the compiled layout is reused while the body's hash is unchanged.

## Limitations

- JSON request bodies only.
- Whole-document saves, no patch.
- No precompiled layouts, no sub-agent mode.
