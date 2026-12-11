import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { load } from '../src/load.ts'
import { PREVIEW_META } from '../src/preview/tool.ts'
import type { ToolSet } from '../src/types.ts'

const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } })
const ok = (schema: unknown) => ({ 200: { description: 'ok', content: { 'application/json': { schema } } } })

const THING = {
  type: 'object',
  properties: {
    _id: { type: 'string' },
    title: { type: 'string' },
    content: { type: 'string' },
    updatedAt: { type: 'string' }
  }
}
const BODY = { type: 'object', properties: { title: { type: 'string' }, content: { type: 'string' } } }
const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
const label = { id: { name: 'thingTitle', operation: 'getThing', field: '/title' } }

/** a document of things: a PUT, and a PATCH offering only the content */
function makeDoc (change: (d: any) => void = () => {}): any {
  const d: any = {
    openapi: '3.1.0',
    info: { title: 'things', version: '1' },
    servers: [{ url: 'https://things.test/api' }],
    paths: {
      '/things/{id}': {
        parameters: [idParam],
        get: { operationId: 'getThing', responses: ok(THING) },
        put: {
          operationId: 'putThing',
          requestBody: { required: true, content: { 'application/json': { schema: BODY } } },
          responses: ok(THING),
          'x-agent': { name: 'put_thing', labels: label, before: { operation: 'getThing' } }
        },
        patch: {
          operationId: 'patchThing',
          requestBody: { required: true, content: { 'application/json': { schema: BODY } } },
          responses: ok(THING),
          'x-agent': { name: 'patch_thing', bodyFields: ['content'], labels: label, before: { operation: 'getThing' } }
        }
      },
      '/things/{id}/live': {
        parameters: [idParam],
        get: { operationId: 'getLive', responses: ok(BODY) }
      }
    }
  }
  change(d)
  return d
}

const BEFORE = { _id: 't1', title: 'Thing one', content: 'old', updatedAt: 'u1' }
const LIVE = { title: 'Thing one', content: 'new' }
const GRANT = { type: 'object', properties: { who: { type: 'string' }, can: { type: 'array', items: { type: 'string' } } } }
const GRANTS = [{ who: 'team', can: ['read', 'write'] }]

function fixture (options: { fail?: string[] } = {}) {
  const calls: { method: string, url: string, cookie: string | null }[] = []
  const fetchFn = (async (input: Request) => {
    calls.push({ method: input.method, url: input.url, cookie: input.headers.get('cookie') })
    const path = new URL(input.url).pathname
    if (options.fail?.includes(path)) return new Response('down', { status: 503 })
    if (path.endsWith('/live')) return json(LIVE)
    if (path.endsWith('/grants')) return json(GRANTS)
    return json(BEFORE)
  }) as unknown as typeof globalThis.fetch
  return { calls, open: (doc: any = makeDoc()) => load(doc, { fetch: fetchFn }) }
}

const preview = (ts: ToolSet, args: Record<string, unknown>) =>
  ts.tools.find(t => t.name === 'preview_change')!.execute(args, { identity: 'u1', headers: { cookie: 'session=1' } } as any) as Promise<any>

const base = { id: 't1', thingTitle: 'Thing one' }

describe('preview_change over plain PUT and PATCH operations', () => {
  it('a covered operation carries the marker, an uncovered one does not', async () => {
    const ts = await fixture().open()
    assert.deepEqual(ts.tools.find(t => t.name === 'put_thing')!.meta, { [PREVIEW_META]: { tool: 'preview_change' } })
    assert.equal(ts.tools.find(t => t.name === 'preview_change')!.inputSchema.properties.tool.enum.toSorted().join(), 'patch_thing,put_thing')
    const without = await fixture().open(makeDoc(d => { delete d.paths['/things/{id}'].put['x-agent'].before }))
    assert.equal(without.tools.find(t => t.name === 'put_thing')!.meta, undefined)
  })

  it('reads once what the label, before and live reads share', async () => {
    const f = fixture()
    const ts = await f.open(makeDoc(d => { d.paths['/things/{id}'].put['x-agent'].live = { operation: 'getThing' } }))
    const r = await preview(ts, { tool: 'put_thing', arguments: { ...base, title: 'Thing one', content: 'new' } })
    assert.equal(r.isError, undefined, r.text)
    assert.equal(r.structuredContent.target.label, 'Thing one')
    assert.equal(r.structuredContent.summary.equalsLive, false)
    assert.deepEqual(f.calls.map(c => `${c.method} ${new URL(c.url).pathname}`), ['GET /api/things/t1'])
  })

  it('PUT: fields the body cannot carry are not removals', async () => {
    const ts = await fixture().open()
    const r = await preview(ts, { tool: 'put_thing', arguments: { ...base, title: 'Thing one', content: 'new' } })
    assert.equal(r.isError, undefined, r.text)
    assert.deepEqual(r.structuredContent.changes, [{ path: '/content', kind: 'value', before: 'old', after: 'new' }])
    assert.deepEqual(r.structuredContent.summary.fields, { changed: 1, added: 0, removed: 0 })
    assert.equal(r.structuredContent.summary.noChange, false)
  })

  it('PUT: a property of the body schema the call leaves out is removed', async () => {
    const ts = await fixture().open()
    const r = await preview(ts, { tool: 'put_thing', arguments: { ...base, content: 'old' } })
    assert.deepEqual(r.structuredContent.changes, [{ path: '/title', kind: 'value', before: 'Thing one' }])
  })

  it('PATCH: only the keys sent change', async () => {
    const ts = await fixture().open()
    const r = await preview(ts, { tool: 'patch_thing', arguments: { ...base, content: 'new' } })
    assert.deepEqual(r.structuredContent.changes.map((c: any) => c.path), ['/content'])
    assert.equal(r.structuredContent.summary.noChange, false)
    assert.equal(r.structuredContent.summary.persists, true)
    assert.doesNotMatch(r.text, /nothing is stored/)
    const same = await preview(ts, { tool: 'patch_thing', arguments: { ...base, content: 'old' } })
    assert.equal(same.structuredContent.summary.noChange, true)
  })

  it('the label is read, not taken from the arguments', async () => {
    const f = fixture()
    const ts = await f.open()
    const r = await preview(ts, { tool: 'put_thing', arguments: { ...base, thingTitle: 'WRONG', title: 'Thing one', content: 'new' } })
    assert.equal(r.structuredContent.target.label, 'Thing one')
    assert.equal(r.structuredContent.target.title, undefined)
    assert.ok(!('draft' in r.structuredContent.target))
    assert.ok(!('equalsLive' in r.structuredContent.summary))
    assert.ok(f.calls.some(c => c.cookie === 'session=1'), 'reads carry the call context')
  })

  it('a failed label read leaves the label out, a failed before read fails the preview', async () => {
    // the label and the before are one GET here: fail it for the former only through a dedicated read
    const doc = makeDoc(d => {
      d.paths['/things/{id}/title'] = { parameters: [idParam], get: { operationId: 'getTitle', responses: ok({ type: 'object', properties: { name: { type: 'string' } } }) } }
      d.paths['/things/{id}'].put['x-agent'].labels = { id: { name: 'thingTitle', operation: 'getTitle', field: '/name' } }
    })
    const ts = await fixture({ fail: ['/api/things/t1/title'] }).open(doc)
    const r = await preview(ts, { tool: 'put_thing', arguments: { id: 't1', thingTitle: 'x', title: 'Thing one', content: 'new' } })
    assert.equal(r.isError, undefined, r.text)
    assert.ok(!('label' in r.structuredContent.target))
    const down = await fixture({ fail: ['/api/things/t1'] }).open()
    const failed = await preview(down, { tool: 'put_thing', arguments: { ...base, title: 'a', content: 'b' } })
    assert.equal(failed.isError, true)
    assert.match(failed.text, /Preview failed/)
  })

  it('live compares the after with the live read, and body picks one part of the after', async () => {
    const whole = await fixture().open(makeDoc(d => { d.paths['/things/{id}'].put['x-agent'].live = { operation: 'getLive' } }))
    const same = await preview(whole, { tool: 'put_thing', arguments: { ...base, title: 'Thing one', content: 'new' } })
    assert.equal(same.structuredContent.target.draft, true)
    assert.equal(same.structuredContent.summary.equalsLive, true)
    const other = await preview(whole, { tool: 'put_thing', arguments: { ...base, title: 'Other', content: 'new' } })
    assert.equal(other.structuredContent.summary.equalsLive, false)
    const part = await fixture().open(makeDoc(d => { d.paths['/things/{id}'].put['x-agent'].live = { operation: 'getLive', field: '/content', body: '/content' } }))
    const partial = await preview(part, { tool: 'put_thing', arguments: { ...base, title: 'Other', content: 'new' } })
    assert.equal(partial.structuredContent.summary.equalsLive, true)
  })

  it('a failed live read leaves equalsLive out', async () => {
    const ts = await fixture({ fail: ['/api/things/t1/live'] }).open(makeDoc(d => { d.paths['/things/{id}'].put['x-agent'].live = { operation: 'getLive' } }))
    const r = await preview(ts, { tool: 'put_thing', arguments: { ...base, title: 'a', content: 'b' } })
    assert.equal(r.isError, undefined, r.text)
    assert.equal(r.structuredContent.target.draft, true)
    assert.ok(!('equalsLive' in r.structuredContent.summary))
  })

  // A call that sends no document (a publish, a draft cancel): it turns the state `before` reads into the one `after`
  // reads, both from the API, the second at the time of the preview.
  const PAGE = { _id: 'p1', title: 'Page one', config: { title: 'Page one', content: 'live' }, draftConfig: { title: 'Page one', content: 'draft' } }
  const CONFIG = { type: 'object', properties: { title: { type: 'string' }, content: { type: 'string' }, _html: { type: 'string', readOnly: true } } }
  const PAGE_SCHEMA = { type: 'object', properties: { _id: { type: 'string' }, title: { type: 'string' }, config: CONFIG, draftConfig: CONFIG } }
  const withPublish = (xAgent: Record<string, unknown>) => makeDoc(d => {
    d.paths['/pages/{id}'] = { parameters: [idParam], get: { operationId: 'getPage', responses: ok(PAGE_SCHEMA) } }
    d.paths['/pages/{id}/draft'] = { parameters: [idParam], post: { operationId: 'publishPage', responses: ok(PAGE_SCHEMA), 'x-agent': { name: 'publish_page', ...xAgent } } }
  })
  const pages = () => {
    const calls: string[] = []
    const fetchFn = (async (input: Request) => {
      calls.push(`${input.method} ${new URL(input.url).pathname}`)
      return json(PAGE)
    }) as unknown as typeof globalThis.fetch
    return { calls, open: (doc: any) => load(doc, { fetch: fetchFn }) }
  }
  const publish = { labels: { id: { name: 'pageTitle', operation: 'getPage', field: '/title' } }, before: { operation: 'getPage', field: '/config' }, after: { operation: 'getPage', field: '/draftConfig' } }

  it('after: a call with no document previews the change from the before read to the after read', async () => {
    const f = pages()
    const ts = await f.open(withPublish(publish))
    assert.deepEqual(ts.tools.find(t => t.name === 'publish_page')!.meta, { [PREVIEW_META]: { tool: 'preview_change' } })
    const r = await preview(ts, { tool: 'publish_page', arguments: { id: 'p1', pageTitle: 'Page one' } })
    assert.equal(r.isError, undefined, r.text)
    const p = r.structuredContent
    assert.equal(p.target.label, 'Page one')
    assert.equal(p.target.draft, undefined)
    assert.equal(p.summary.persists, true)
    assert.equal(p.summary.noChange, false)
    assert.deepEqual(p.changes.map((c: any) => c.path), ['/content'])
    assert.deepEqual([...new Set(f.calls)], ['GET /api/pages/p1'], 'one GET for the label, before and after, nothing else sent')
  })

  // a document that keeps a large schema out of its responses (a placeholder object) names where the real one is read:
  // the diff knows its readOnly fields (a rendered _html), the same as a form's preview
  it('after: a declared schemaOperation gives the diff its schema, readOnly fields left out', async () => {
    const page = { ...PAGE, config: { title: 'Page one', content: 'live', _html: '<p>live</p>' }, draftConfig: { title: 'Page one', content: 'live', _html: '<p class="x">live</p>' } }
    const calls: string[] = []
    const fetchFn = (async (input: Request) => {
      const path = new URL(input.url).pathname
      calls.push(`${input.method} ${path}`)
      return json(path.endsWith('/schema') ? CONFIG : page)
    }) as unknown as typeof globalThis.fetch
    const declared = { ...publish, before: { ...publish.before, schemaOperation: 'getPageSchema' }, after: { ...publish.after, schemaOperation: 'getPageSchema' } }
    const doc = withPublish(declared)
    doc.paths['/pages/{id}/schema'] = { parameters: [idParam], get: { operationId: 'getPageSchema', responses: ok({ type: 'object' }) } }
    doc.paths['/pages/{id}'].get.responses = ok({ type: 'object', properties: { title: { type: 'string' }, config: { type: 'object' }, draftConfig: { type: 'object' } } })
    const ts = await load(doc, { fetch: fetchFn })
    const r = await preview(ts, { tool: 'publish_page', arguments: { id: 'p1', pageTitle: 'Page one' } })
    assert.equal(r.isError, undefined, r.text)
    assert.equal(r.structuredContent.summary.noChange, true, 'only the rendered _html differs')
    assert.ok(calls.includes('GET /api/pages/p1/schema'))
    await assert.rejects(load(withPublish({ ...publish, after: { ...publish.after, schemaOperation: 'nope' } })), /after\.schemaOperation names "nope"/)
  })

  it('after: the same before and after read is no change', async () => {
    const ts = await pages().open(withPublish({ ...publish, after: { operation: 'getPage', field: '/config' } }))
    const r = await preview(ts, { tool: 'publish_page', arguments: { id: 'p1', pageTitle: 'Page one' } })
    assert.equal(r.structuredContent.summary.noChange, true)
  })

  it('after needs a before, and goes without live', async () => {
    await assert.rejects(load(withPublish({ after: { operation: 'getPage', field: '/draftConfig' } })), /publishPage: after needs a before/)
    await assert.rejects(load(withPublish({ ...publish, live: { operation: 'getPage', field: '/config' } })), /publishPage: after and live/)
    await assert.rejects(load(withPublish({ ...publish, after: { operation: 'getPage', field: '/missing' } })), /field "\/missing" is not in the response schema of "getPage"/)
  })

  it('a before on a POST or a DELETE fails the load', async () => {
    const post = makeDoc(d => {
      d.paths['/things'] = { post: { operationId: 'createThing', requestBody: { content: { 'application/json': { schema: BODY } } }, responses: ok(THING), 'x-agent': { before: { operation: 'getThing' } } } }
    })
    await assert.rejects(load(post), /createThing: before is for a PUT or a PATCH, not a POST/)
    const del = makeDoc(d => { d.paths['/things/{id}'].delete = { operationId: 'deleteThing', responses: ok({}), 'x-agent': { before: { operation: 'getThing' } } } })
    await assert.rejects(load(del), /deleteThing: before is for a PUT or a PATCH, not a DELETE/)
  })

  it('a before or a live that cannot be read fails the load', async () => {
    const at = (change: (x: any) => void) => load(makeDoc(d => change(d.paths['/things/{id}'].put['x-agent'])))
    await assert.rejects(at(x => { x.before = { operation: 'nope' } }), /putThing: before names "nope", which is not an operation in this document/)
    await assert.rejects(at(x => { x.before = { operation: 'putThing' } }), /before names "putThing", a PUT: a read is a GET/)
    await assert.rejects(at(x => { x.before = { operation: 'getThing', field: '/missing' } }), /field "\/missing" is not in the response schema of "getThing"/)
    await assert.rejects(at(x => { x.live = { operation: 'getLive' }; delete x.before }), /putThing: live needs a before/)
    await assert.rejects(at(x => { x.live = { operation: 'getLive', body: '/' } }), /x-agent invalid|live/)
    await assert.rejects(load(makeDoc(d => {
      d.paths['/other/{key}'] = { parameters: [{ name: 'key', in: 'path', required: true, schema: { type: 'string' } }], get: { operationId: 'getOther', responses: ok(THING) } }
      d.paths['/things/{id}'].put['x-agent'].before = { operation: 'getOther' }
    })), /needs path parameter "key", which putThing does not supply/)
  })

  it('PUT of a whole list: the entries sent back unchanged are not added, only the new one counts', async () => {
    // a list replaced at once (permissions): judged on its body alone, re-sending the entries already there reads as granting them
    const ts = await fixture().open(makeDoc(d => {
      d.paths['/things/{id}/grants'] = {
        parameters: [idParam],
        get: { operationId: 'getGrants', responses: ok({ type: 'array', items: GRANT }) },
        put: {
          operationId: 'putGrants',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'array', items: GRANT } } } },
          responses: ok({ type: 'array', items: GRANT }),
          'x-agent': { name: 'put_grants', before: { operation: 'getGrants' } }
        }
      }
    }))
    const r = await preview(ts, { tool: 'put_grants', arguments: { id: 't1', body: [...GRANTS, { who: 'anyone', can: ['read'] }] } })
    assert.equal(r.isError, undefined, r.text)
    assert.equal(r.structuredContent.changes.length, 1)
    assert.match(r.text, /1 item added, 0 removed, 1 unchanged/)
  })

  it('invalid arguments make preview_change answer an error', async () => {
    const f = fixture()
    const ts = await f.open()
    const r = await preview(ts, { tool: 'put_thing', arguments: { ...base, title: 5, extra: true } })
    assert.equal(r.isError, true)
    assert.match(r.text, /Preview failed: Invalid parameters/)
    const missing = await preview(ts, { tool: 'put_thing', arguments: { title: 'x' } })
    assert.equal(missing.isError, true)
    assert.equal(f.calls.length, 0, 'nothing is read for an invalid call')
  })

  it('no request other than GET is sent', async () => {
    const f = fixture()
    const ts = await f.open(makeDoc(d => { d.paths['/things/{id}'].put['x-agent'].live = { operation: 'getLive' } }))
    await preview(ts, { tool: 'put_thing', arguments: { ...base, title: 'a', content: 'b' } })
    await preview(ts, { tool: 'patch_thing', arguments: { ...base, content: 'b' } })
    // the label and the before read one GET: getThing and getLive, then getThing
    assert.equal(f.calls.length, 3)
    assert.deepEqual([...new Set(f.calls.map(c => c.method))], ['GET'])
  })
})
