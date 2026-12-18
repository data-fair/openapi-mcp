import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { load } from '../src/load.ts'
import { createFormSessions, type FormSessions } from '../src/editor/form-sessions.ts'
import { toolsForScopes } from '../src/scopes.ts'
import { PREVIEW_META } from '../src/preview/tool.ts'
import type { ToolSet } from '../src/types.ts'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import { createMcpServer } from '../src/adapters/mcp.ts'

const ITEM_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', title: 'Title' },
    text: { type: 'string', title: 'Text' },
    updatedAt: { type: 'string', readOnly: true }
  }
}

const doc = {
  openapi: '3.1.0',
  info: { title: 't', version: '1' },
  paths: {
    '/items/{id}': {
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      get: { operationId: 'readLive', responses: { 200: { description: 'ok', content: { 'application/json': { schema: ITEM_SCHEMA } } } } }
    },
    '/items/{id}/meta': {
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      get: { operationId: 'readMeta', responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string' } } } } } } } }
    },
    '/items/{id}/draft': {
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      get: { operationId: 'readDraft', responses: { 200: { description: 'ok', content: { 'application/json': { schema: ITEM_SCHEMA } } } } },
      put: {
        operationId: 'updateDraft',
        requestBody: { content: { 'application/json': { schema: ITEM_SCHEMA } } },
        responses: { 200: { description: 'ok' } },
        'x-agent': {
          name: 'item',
          title: { en: 'Edit an item' },
          editor: { readOperation: 'readDraft', label: { operation: 'readMeta', field: '/name' }, live: { operation: 'readLive' } }
        }
      }
    }
  }
}

const LIVE = { title: 'Item one', text: 'live\ntext', updatedAt: 'l1' }

function fixture (source: Record<string, unknown> = doc, options: { failReads?: boolean, putGate?: Promise<void>, live?: Record<string, unknown>, draft?: Record<string, unknown>, formSessions?: FormSessions } = {}) {
  const calls: { method: string, url: string, cookie: string | null }[] = []
  let draft: Record<string, unknown> = options.draft ?? { title: 'Item one', text: 'a\nc', updatedAt: 'd1' }
  const fetchFn = (async (input: Request) => {
    calls.push({ method: input.method, url: input.url, cookie: input.headers.get('cookie') })
    const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } })
    if (input.method === 'PUT') {
      await options.putGate
      draft = { ...(await input.json() as Record<string, unknown>), updatedAt: 'd2' }
      return json(draft)
    }
    if (input.url.endsWith('/draft')) return json(draft)
    if (options.failReads) return new Response('down', { status: 503 })
    if (input.url.endsWith('/meta')) return json({ name: 'Item one' })
    return json(options.live ?? LIVE)
  }) as unknown as typeof globalThis.fetch
  return { calls, fetchFn, open: () => load(source, { fetch: fetchFn, baseUrl: 'https://api.test/v1', formSessions: options.formSessions }) }
}

const call = (toolSet: ToolSet, name: string, args: Record<string, unknown>) => toolSet.tools.find(t => t.name === name)!.execute(args)

describe('preview_change over form sessions', () => {
  it('a covered form tool carries the marker and preview_change is read-only', async () => {
    const toolSet = await fixture().open()
    const tool = (name: string) => toolSet.tools.find(t => t.name === name)!
    for (const name of ['form_setFieldValue', 'form_setData', 'form_editArray', 'form_saveForm', 'form_reloadForm']) {
      assert.deepEqual(tool(name).meta, { [PREVIEW_META]: { tool: 'preview_change' } }, name)
    }
    assert.equal(tool('form_getData').meta, undefined)
    assert.equal(tool('preview_change').annotations.readOnlyHint, true)
    assert.deepEqual(tool('preview_change').inputSchema.required, ['tool', 'arguments'])
    assert.deepEqual(tool('preview_change').inputSchema.properties.tool.enum.toSorted(), ['form_editArray', 'form_reloadForm', 'form_saveForm', 'form_setData', 'form_setFieldValue'])
  })

  it('preview of a field change names the target and gives the diff', async () => {
    const toolSet = await fixture().open()
    const r: any = await call(toolSet, 'preview_change', { tool: 'form_setFieldValue', arguments: { form: 'item', id: 'i1', path: '/text', value: 'a\nb\nc' } })
    assert.equal(r.isError, undefined, r.text)
    assert.equal(r.structuredContent.target.title, 'Edit an item')
    assert.equal(r.structuredContent.target.label, 'Item one')
    assert.equal(r.structuredContent.target.draft, true)
    assert.deepEqual(r.structuredContent.summary.lines, { added: 1, removed: 0, unchanged: 2 })
    assert.equal(r.structuredContent.summary.equalsLive, false)
    assert.equal(r.structuredContent.summary.noChange, false)
    assert.deepEqual(r.structuredContent.changes, [{ path: '/text', title: 'Text', kind: 'text', lines: [{ op: '+', text: 'b' }], unchanged: 2 }])
    assert.match(r.text, /\/text/)
  })

  // a form whose save is destructive (a live document edited directly: saving publishes) says so in its previews, so a
  // client gating the form tools can treat a save of that form as it treats the operation itself
  it('the preview of a form whose write is destructive says so', async () => {
    const destructive = structuredClone(doc) as any
    destructive.paths['/items/{id}/draft'].put['x-agent'].annotations = { destructiveHint: true }
    const toolSet = await fixture(destructive).open()
    const r: any = await call(toolSet, 'preview_change', { tool: 'form_setFieldValue', arguments: { form: 'item', id: 'i1', path: '/text', value: 'x' } })
    assert.equal(r.isError, undefined, r.text)
    assert.equal(r.structuredContent.target.destructive, true)
    const plain: any = await call(await fixture().open(), 'preview_change', { tool: 'form_setFieldValue', arguments: { form: 'item', id: 'i1', path: '/text', value: 'x' } })
    assert.equal(plain.structuredContent.target.destructive, undefined)
  })

  it('a preview opens a session when none is open and changes nothing', async () => {
    const f = fixture()
    const toolSet = await f.open()
    const r: any = await call(toolSet, 'preview_change', { tool: 'form_setFieldValue', arguments: { form: 'item', id: 'i1', path: '/title', value: 'Other', save: true } })
    assert.equal(r.isError, undefined, r.text)
    assert.deepEqual(r.structuredContent.changes, [{ path: '/title', title: 'Title', kind: 'value', before: 'Item one', after: 'Other' }])
    const data = await call(toolSet, 'form_getData', { form: 'item', id: 'i1' })
    assert.match(data.text, /Item one/)
    assert.doesNotMatch(data.text, /Other/)
    assert.deepEqual(f.calls.filter(c => c.method !== 'GET'), [])
  })

  it('unsaved edits are the before of a non-saving call', async () => {
    const toolSet = await fixture().open()
    const set = await call(toolSet, 'form_setFieldValue', { form: 'item', id: 'i1', path: '/title', value: 'B' })
    assert.equal(set.isError, undefined, set.text)
    const r: any = await call(toolSet, 'preview_change', { tool: 'form_setFieldValue', arguments: { form: 'item', id: 'i1', path: '/text', value: 'a\nb\nc' } })
    assert.equal(r.isError, undefined, r.text)
    assert.deepEqual(r.structuredContent.changes.map((c: any) => c.path), ['/text'])
    assert.equal(r.structuredContent.summary.unsavedIncluded, undefined)
    // a saving write measures against the server copy and carries the earlier edit along
    const saving: any = await call(toolSet, 'preview_change', { tool: 'form_setFieldValue', arguments: { form: 'item', id: 'i1', path: '/text', value: 'a\nb\nc', save: true } })
    assert.equal(saving.isError, undefined, saving.text)
    assert.deepEqual(saving.structuredContent.changes.map((c: any) => c.path).sort(), ['/text', '/title'])
    assert.equal(saving.structuredContent.summary.unsavedIncluded, true)
    // saveForm measures against the server copy too: the unsaved edit is its change
    const save: any = await call(toolSet, 'preview_change', { tool: 'form_saveForm', arguments: { form: 'item', id: 'i1' } })
    assert.deepEqual(save.structuredContent.changes.map((c: any) => c.path), ['/title'])
    assert.equal(save.structuredContent.summary.unsavedIncluded, true)
  })

  it('the defaults a form adds on load are neither a change nor a difference with live', async () => {
    const withDefaults = structuredClone(doc) as any
    withDefaults.paths['/items/{id}/draft'].put.requestBody.content['application/json'].schema = {
      ...ITEM_SCHEMA,
      properties: { ...ITEM_SCHEMA.properties, fluid: { type: 'boolean', title: 'Full width', default: false }, tags: { type: 'array', items: { type: 'string' } } }
    }
    const toolSet = await fixture(withDefaults).open()
    const save: any = await call(toolSet, 'preview_change', { tool: 'form_saveForm', arguments: { form: 'item', id: 'i1' } })
    assert.equal(save.isError, undefined, save.text)
    assert.equal(save.structuredContent.summary.noChange, true)
    assert.equal(save.structuredContent.summary.unsavedIncluded, false)
    const restore: any = await call(toolSet, 'preview_change', { tool: 'form_setData', arguments: { form: 'item', id: 'i1', data: { text: LIVE.text } } })
    assert.equal(restore.structuredContent.summary.equalsLive, true)
  })

  it('a persisting preview lists the defaults the save stores for the first time', async () => {
    const withDefaults = structuredClone(doc) as any
    const props: Record<string, unknown> = { ...ITEM_SCHEMA.properties }
    for (let i = 0; i < 12; i++) props[`d${i}`] = { type: 'integer', default: i }
    withDefaults.paths['/items/{id}/draft'].put.requestBody.content['application/json'].schema = { ...ITEM_SCHEMA, properties: props }
    const toolSet = await fixture(withDefaults).open()
    const save: any = await call(toolSet, 'preview_change', { tool: 'form_saveForm', arguments: { form: 'item', id: 'i1' } })
    assert.equal(save.isError, undefined, save.text)
    assert.equal(save.structuredContent.summary.noChange, true)
    assert.deepEqual(save.structuredContent.summary.defaultsStored, { count: 12, paths: Array.from({ length: 10 }, (_, i) => `/d${i}`) })
    assert.match(save.text, /the save also stores 12 default values the stored document lacks \(\/d0, .*\/d9, …\)/)
    const asked: any = await call(toolSet, 'preview_change', { tool: 'form_setFieldValue', arguments: { form: 'item', id: 'i1', path: '/d0', value: 5, save: true } })
    assert.equal(asked.structuredContent.summary.defaultsStored.count, 11)
    // a draft write stores nothing: no list
    const draft: any = await call(toolSet, 'preview_change', { tool: 'form_setFieldValue', arguments: { form: 'item', id: 'i1', path: '/title', value: 'B' } })
    assert.equal(draft.structuredContent.summary.persists, false)
    assert.equal('defaultsStored' in draft.structuredContent.summary, false)
    // a server copy holding every key: no list
    const plain: any = await call(await fixture().open(), 'preview_change', { tool: 'form_saveForm', arguments: { form: 'item', id: 'i1' } })
    assert.equal('defaultsStored' in plain.structuredContent.summary, false)
  })

  it('a reload refilling computed defaults and consts is no change, and equals a live copy filled the same way', async () => {
    const filled = structuredClone(doc) as any
    filled.paths['/items/{id}/draft'].put.requestBody.content['application/json'].schema = {
      ...ITEM_SCHEMA,
      properties: {
        ...ITEM_SCHEMA.properties,
        slug: { type: 'string', layout: { getDefaultData: 'rootData.title + "-slug"' } },
        kind: { type: 'string', const: 'item' }
      }
    }
    const toolSet = await fixture(filled, { draft: { ...LIVE } }).open()
    const unedited: any = await call(toolSet, 'preview_change', { tool: 'form_reloadForm', arguments: { form: 'item', id: 'i1' } })
    assert.equal(unedited.isError, undefined, unedited.text)
    assert.equal(unedited.structuredContent.summary.noChange, true)
    assert.equal(unedited.structuredContent.summary.equalsLive, true)
    await call(toolSet, 'form_setFieldValue', { form: 'item', id: 'i1', path: '/text', value: 'edited' })
    const edited: any = await call(toolSet, 'preview_change', { tool: 'form_reloadForm', arguments: { form: 'item', id: 'i1' } })
    assert.deepEqual(edited.structuredContent.changes.map((c: any) => c.path), ['/text'])
    assert.equal(edited.structuredContent.summary.equalsLive, true)
  })

  it('a reload changing only the defaults a form adds is no change, and one dropping an edit shows only it', async () => {
    const withDefaults = structuredClone(doc) as any
    withDefaults.paths['/items/{id}/draft'].put.requestBody.content['application/json'].schema = {
      ...ITEM_SCHEMA,
      properties: { ...ITEM_SCHEMA.properties, fluid: { type: 'boolean', title: 'Full width', default: false }, tags: { type: 'array', items: { type: 'string' } } }
    }
    const toolSet = await fixture(withDefaults, { draft: { ...LIVE, tags: [] } }).open()
    const unedited: any = await call(toolSet, 'preview_change', { tool: 'form_reloadForm', arguments: { form: 'item', id: 'i1' } })
    assert.equal(unedited.isError, undefined, unedited.text)
    assert.equal(unedited.structuredContent.summary.noChange, true)
    assert.equal(unedited.structuredContent.summary.equalsLive, true)
    await call(toolSet, 'form_setFieldValue', { form: 'item', id: 'i1', path: '/title', value: 'Edited' })
    const edited: any = await call(toolSet, 'preview_change', { tool: 'form_reloadForm', arguments: { form: 'item', id: 'i1' } })
    assert.deepEqual(edited.structuredContent.changes, [{ path: '/title', title: 'Title', kind: 'value', before: 'Edited', after: 'Item one' }])
    assert.equal(edited.structuredContent.summary.equalsLive, true)
  })

  it('a live property the form strips on load is a difference with live', async () => {
    const closed = structuredClone(doc) as any
    closed.paths['/items/{id}/draft'].put.requestBody.content['application/json'].schema = { ...ITEM_SCHEMA, additionalProperties: false }
    const f = fixture(closed, { live: { ...LIVE, secret: 'only on live' } })
    const toolSet = await f.open()
    const r: any = await call(toolSet, 'preview_change', { tool: 'form_setData', arguments: { form: 'item', id: 'i1', data: { title: LIVE.title, text: LIVE.text } } })
    assert.equal(r.isError, undefined, r.text)
    assert.equal(r.structuredContent.summary.equalsLive, false)
  })

  it('restoring the live content says equalsLive', async () => {
    const toolSet = await fixture().open()
    const r: any = await call(toolSet, 'preview_change', { tool: 'form_setData', arguments: { form: 'item', id: 'i1', data: LIVE } })
    assert.equal(r.isError, undefined, r.text)
    assert.equal(r.structuredContent.summary.equalsLive, true)
    assert.equal(r.structuredContent.summary.noChange, false)
  })

  it('says a call asking to save persists, whatever the session would decide at preview time', async () => {
    // an invalid form now may be made valid before the call by another conversation of the same caller
    const required = structuredClone(doc) as any
    required.paths['/items/{id}/draft'].put.requestBody.content['application/json'].schema.required = ['title']
    const toolSet = await fixture(required).open()
    const invalid: any = await call(toolSet, 'preview_change', { tool: 'form_setFieldValue', arguments: { form: 'item', id: 'i1', path: '/title', value: '', save: true } })
    assert.equal(invalid.isError, undefined, invalid.text)
    assert.equal(invalid.structuredContent.summary.persists, true)
    const asText: any = await call(toolSet, 'preview_change', { tool: 'form_setFieldValue', arguments: { form: 'item', id: 'i1', path: '/text', value: 'x', save: 'true' } })
    assert.equal(asText.structuredContent.summary.persists, true)

    // a save in flight settles before the call
    let release!: () => void
    const f = fixture(doc, { putGate: new Promise<void>(resolve => { release = resolve }) })
    const gated = await f.open()
    await call(gated, 'form_setFieldValue', { form: 'item', id: 'i1', path: '/title', value: 'B' })
    const saving = call(gated, 'form_saveForm', { form: 'item', id: 'i1' })
    await new Promise(resolve => setTimeout(resolve, 20))
    const during: any = await call(gated, 'preview_change', { tool: 'form_setFieldValue', arguments: { form: 'item', id: 'i1', path: '/text', value: 'x', save: true } })
    assert.equal(during.isError, undefined, during.text)
    assert.equal(during.structuredContent.summary.persists, true)
    release()
    await saving
  })

  it('says whether the call persists: only a call that would save does', async () => {
    const required = structuredClone(doc) as any
    required.paths['/items/{id}/draft'].put.requestBody.content['application/json'].schema.required = ['title']
    const toolSet = await fixture(required).open()
    const persists = async (tool: string, args: Record<string, unknown>) => {
      const r: any = await call(toolSet, 'preview_change', { tool, arguments: { form: 'item', id: 'i1', ...args } })
      assert.equal(r.isError, undefined, r.text)
      return r
    }
    const draft = await persists('form_setFieldValue', { path: '/text', value: 'x' })
    assert.equal(draft.structuredContent.summary.persists, false)
    assert.match(draft.text, /changes only the form session, nothing is stored/)
    const saving = await persists('form_setFieldValue', { path: '/text', value: 'x', save: true })
    assert.equal(saving.structuredContent.summary.persists, true)
    assert.doesNotMatch(saving.text, /nothing is stored/)
    assert.equal((await persists('form_saveForm', {})).structuredContent.summary.persists, true)
    assert.equal((await persists('form_reloadForm', {})).structuredContent.summary.persists, false)
  })

  it('a call changing nothing says noChange, and a form without live has no draft nor equalsLive', async () => {
    const plain = structuredClone(doc) as any
    delete plain.paths['/items/{id}/draft'].put['x-agent'].editor.live
    const toolSet = await fixture(plain).open()
    const r: any = await call(toolSet, 'preview_change', { tool: 'form_setFieldValue', arguments: { form: 'item', id: 'i1', path: '/title', value: 'Item one' } })
    assert.equal(r.isError, undefined, r.text)
    assert.equal(r.structuredContent.summary.noChange, true)
    assert.equal(r.structuredContent.target.draft, undefined)
    assert.equal('equalsLive' in r.structuredContent.summary, false)
  })

  it('a failed label or live read leaves its field out, the preview stands', async () => {
    const f = fixture(doc, { failReads: true })
    const toolSet = await f.open()
    const r: any = await call(toolSet, 'preview_change', { tool: 'form_reloadForm', arguments: { form: 'item', id: 'i1' } })
    assert.equal(r.isError, undefined, r.text)
    assert.equal('label' in r.structuredContent.target, false)
    assert.equal('equalsLive' in r.structuredContent.summary, false)
    assert.equal(r.structuredContent.target.draft, true)
    assert.equal(r.structuredContent.summary.noChange, true)
  })

  it('reads once when label and live name the same operation', async () => {
    const shared = structuredClone(doc) as any
    shared.paths['/items/{id}/draft'].put['x-agent'].editor.label = { operation: 'readLive', field: '/title' }
    const f = fixture(shared)
    const toolSet = await f.open()
    await call(toolSet, 'form_getData', { form: 'item', id: 'i1' })
    f.calls.length = 0
    const r: any = await call(toolSet, 'preview_change', { tool: 'form_setFieldValue', arguments: { form: 'item', id: 'i1', path: '/text', value: 'x' } })
    assert.equal(r.isError, undefined, r.text)
    assert.equal(r.structuredContent.target.label, 'Item one')
    assert.equal(r.structuredContent.summary.equalsLive, false)
    assert.deepEqual(f.calls.map(c => `${c.method} ${new URL(c.url).pathname}`), ['GET /v1/items/i1'])
  })

  it('the reads carry the call\'s context', async () => {
    const f = fixture()
    const toolSet = await f.open()
    const tool = toolSet.tools.find(t => t.name === 'preview_change')!
    await tool.execute({ tool: 'form_reloadForm', arguments: { form: 'item', id: 'i1' } }, { headers: { cookie: 'who=alice' } })
    assert.ok(f.calls.length >= 3)
    for (const c of f.calls) assert.equal(c.cookie, 'who=alice', c.url)
  })

  it('preview_change refuses an unknown tool, a missing path parameter and an invalid path as errors', async () => {
    const toolSet = await fixture().open()
    for (const args of [
      { tool: 'form_getData', arguments: { form: 'item', id: 'i1' } },
      { tool: 'nope', arguments: {} },
      { tool: 'form_setFieldValue', arguments: { form: 'item', path: '/text', value: 'x' } },
      { tool: 'form_setFieldValue', arguments: { form: 'other', id: 'i1', path: '/text', value: 'x' } },
      { tool: 'form_setFieldValue', arguments: { form: 'item', id: 'i1', path: '/nope/deep', value: 'x' } },
      { tool: 'form_setFieldValue' }
    ]) {
      const r = await call(toolSet, 'preview_change', args)
      assert.equal(r.isError, true, JSON.stringify(args))
      assert.ok(r.text.length > 0)
    }
  })

  it('a document that names a plain tool preview_change fails the load', async () => {
    const clash = structuredClone(doc) as any
    clash.paths['/items/{id}'].get['x-agent'] = { name: 'preview_change' }
    await assert.rejects(fixture(clash).open(), /preview_change/)
  })

  it('a read declared on an operation that does not exist fails the load', async () => {
    const bad = structuredClone(doc) as any
    bad.paths['/items/{id}/draft'].put['x-agent'].editor.live = { operation: 'missing' }
    await assert.rejects(fixture(bad).open(), /editor\.live names "missing"/)
    const badField = structuredClone(doc) as any
    badField.paths['/items/{id}/draft'].put['x-agent'].editor.label = { operation: 'readMeta', field: '/nope' }
    await assert.rejects(fixture(badField).open(), /field "\/nope"/)
  })

  it('scopes: preview_change is absent for a token that is granted no form', async () => {
    const secured = structuredClone(doc) as any
    secured.paths['/items/{id}/draft'].put.security = [{ oauth2: ['items:write'] }]
    const toolSet = await fixture(secured).open()
    assert.equal(toolsForScopes(toolSet, ['other']).tools.some(t => t.name === 'preview_change'), false)
    assert.equal(toolsForScopes(toolSet, ['items:write']).tools.some(t => t.name === 'preview_change'), true)
  })
})

describe('a form call carries the revision its preview was computed on', () => {
  const STALE = 'the form changed since this call was reviewed; call it again'
  async function mcp (formSessions?: FormSessions) {
    const f = fixture(doc, { formSessions })
    const server = await createMcpServer(await f.open(), { name: 'test', version: '0.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: 'client', version: '0.0.0' })
    await client.connect(clientTransport)
    const callTool = async (name: string, args: Record<string, unknown>, meta?: Record<string, unknown>): Promise<any> =>
      await client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) })
    const save = { form: 'item', id: 'i1', path: '/text', value: 'a\nb\nc', save: true }
    const revisionOf = async () => (await callTool('preview_change', { tool: 'form_setFieldValue', arguments: save })).structuredContent.revision
    const text = async () => JSON.stringify((await callTool('form_getData', { form: 'item', id: 'i1' })).content)
    return { f, callTool, save, revisionOf, text }
  }

  it('the preview carries the session revision', async () => {
    const { revisionOf } = await mcp()
    const revision = await revisionOf()
    assert.equal(typeof revision, 'string')
    assert.equal(await revisionOf(), revision, 'a preview does not change it')
  })

  it('a stale revision refuses a saving call, the session unchanged', async () => {
    const { f, callTool, save, revisionOf, text } = await mcp()
    const revision = await revisionOf()
    await callTool('form_setFieldValue', { form: 'item', id: 'i1', path: '/title', value: 'B' })
    const before = await text()
    const r = await callTool('form_setFieldValue', save, { 'data-fair/preview-revision': revision })
    assert.equal(r.isError, true)
    assert.equal(r.content[0].text, STALE)
    assert.equal(await text(), before)
    assert.deepEqual(f.calls.filter(c => c.method === 'PUT'), [])
    const saveForm = await callTool('form_saveForm', { form: 'item', id: 'i1' }, { 'data-fair/preview-revision': revision })
    assert.equal(saveForm.isError, true)
    assert.equal(saveForm.content[0].text, STALE)
    assert.deepEqual(f.calls.filter(c => c.method === 'PUT'), [])
  })

  it('the first call after a dropped session still checks its revision', async () => {
    // the call that tells the agent its edits were lost is the one most likely to carry an old preview's revision
    let now = 0
    const formSessions = createFormSessions({ ttlMs: 1000, now: () => now })
    const { f, callTool, save, revisionOf } = await mcp(formSessions)
    const revision = await revisionOf()
    await callTool('form_setFieldValue', { form: 'item', id: 'i1', path: '/title', value: 'B' })
    now = 120_000
    formSessions.sweep()
    const r = await callTool('form_setFieldValue', save, { 'data-fair/preview-revision': revision })
    assert.equal(r.isError, true)
    assert.match(JSON.stringify(r.content), /unsaved edits of this form were lost/)
    assert.match(JSON.stringify(r.content), new RegExp(STALE.replace(/[.;]/g, '.')))
    assert.deepEqual(f.calls.filter(c => c.method === 'PUT'), [])
  })

  it('the current revision saves, and a value that is not a string is ignored', async () => {
    const { f, callTool, save, revisionOf } = await mcp()
    const r = await callTool('form_setFieldValue', save, { 'data-fair/preview-revision': await revisionOf() })
    assert.equal(r.isError, undefined, r.content[0].text)
    assert.equal(f.calls.filter(c => c.method === 'PUT').length, 1)
    const ignored = await callTool('form_setFieldValue', { ...save, value: 'other' }, { 'data-fair/preview-revision': 42 })
    assert.equal(ignored.isError, undefined, ignored.content[0].text)
    assert.equal(f.calls.filter(c => c.method === 'PUT').length, 2)
  })
})

describe('preview_change of a create form', () => {
  it('a create form previews a creation, not a diff against the unsaved draft', async () => {
    const create = structuredClone(doc) as any
    const put = create.paths['/items/{id}/draft'].put
    put['x-agent'].editor = {}
    const toolSet = await fixture(create).open()
    const set = await call(toolSet, 'form_setData', { form: 'item', id: 'new', data: { title: 'A' } })
    assert.equal(set.isError, undefined, set.text)
    const r: any = await call(toolSet, 'preview_change', { tool: 'form_setData', arguments: { form: 'item', id: 'new', data: { title: 'B' }, save: true } })
    assert.equal(r.isError, undefined, r.text)
    assert.equal(r.structuredContent.target.creates, true)
    assert.deepEqual(r.structuredContent.changes, [{ path: '/title', title: 'Title', kind: 'value', after: 'B' }])
    assert.match(r.content?.[0]?.text ?? r.text, /creates a new record/)
    // a write that does not save stays a diff of the session (the draft A)
    const draft: any = await call(toolSet, 'preview_change', { tool: 'form_setData', arguments: { form: 'item', id: 'new', data: { title: 'B' } } })
    assert.deepEqual(draft.structuredContent.changes.map((c: any) => c.before), ['A'])
    assert.doesNotMatch(draft.content?.[0]?.text ?? draft.text, /creates a new record/)
    assert.equal(draft.structuredContent.target.creates, true)
    // an edit form is never a creation
    const edit: any = await call(await fixture().open(), 'preview_change', { tool: 'form_setFieldValue', arguments: { form: 'item', id: 'i1', path: '/title', value: 'X', save: true } })
    assert.equal(edit.structuredContent.target.creates, undefined)
  })

  it('the defaults of a create form appear once, in the changes', async () => {
    const create = structuredClone(doc) as any
    const put = create.paths['/items/{id}/draft'].put
    put['x-agent'].editor = {}
    put.requestBody.content['application/json'].schema = { ...ITEM_SCHEMA, properties: { ...ITEM_SCHEMA.properties, fluid: { type: 'boolean', title: 'Full width', default: false } } }
    const toolSet = await fixture(create).open()
    const r: any = await call(toolSet, 'preview_change', { tool: 'form_setData', arguments: { form: 'item', id: 'new', data: { title: 'B' }, save: true } })
    assert.equal(r.isError, undefined, r.text)
    assert.equal(r.structuredContent.summary.defaultsStored, undefined)
    assert.equal(r.structuredContent.changes.filter((c: any) => c.path === '/fluid').length, 1)
    assert.doesNotMatch(r.content?.[0]?.text ?? r.text, /also stores/)
  })
})
