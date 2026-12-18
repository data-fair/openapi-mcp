import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { resolveOperationById } from '../src/spec.ts'
import { resolveEditorOperations } from '../src/editor/operations.ts'
import { buildSessionSpec, createSchemaRegistry, declaredCompileOptions } from '../src/editor/session-spec.ts'

const doc = {
  openapi: '3.1.0',
  info: { title: 't', version: '1' },
  paths: {
    '/collections/{id}/schema': {
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      get: { operationId: 'readSchema', parameters: [{ name: 'mimeType', in: 'query', schema: { type: 'string' } }], responses: { 200: { description: 'ok' } } }
    },
    '/collections/{id}/lines/{lineId}': {
      parameters: [
        { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        { name: 'lineId', in: 'path', required: true, schema: { type: 'string' } }
      ],
      get: { operationId: 'readLine', responses: { 200: { description: 'ok' } } },
      put: {
        operationId: 'updateLine',
        requestBody: { content: { 'application/json': { schema: { type: 'object' } } } },
        responses: { 200: { description: 'ok' } },
        'x-agent': { name: 'item', title: { en: 'Edit a record' }, editor: { schemaOperation: 'readSchema', schemaParams: { mimeType: 'application/schema+json' }, readOperation: 'readLine' } }
      }
    }
  }
}

const LINE_SCHEMA = { type: 'object', required: [], properties: { nom: { type: 'string', title: 'Nom' } } }

function harness (overrides: Record<string, unknown> = {}) {
  const calls: { method: string, url: string, body?: string }[] = []
  const fetchFn = (async (input: Request) => {
    calls.push({ method: input.method, url: input.url, body: input.body ? await input.clone().text() : undefined })
    if (input.url.includes('/schema')) return new Response(JSON.stringify(overrides.schema ?? LINE_SCHEMA), { headers: { 'content-type': 'application/json' } })
    if (input.method === 'GET') return new Response(JSON.stringify({ nom: 'Rennes' }), { headers: { 'content-type': 'application/json' } })
    return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof globalThis.fetch
  const ctx = { doc, baseUrl: 'https://api.test/v1', fetch: fetchFn, locale: 'en', prepareSchema: (schema: any) => ({ ...schema, prepared: true }) }
  const ops = resolveEditorOperations(resolveOperationById(doc, 'updateLine')!, doc)
  return { calls, ctx, ops, registry: createSchemaRegistry() }
}

describe('buildSessionSpec', () => {
  it('loads the document through readOperation', async () => {
    const { calls, ctx, ops, registry } = harness()
    const spec: any = buildSessionSpec(ops, { id: 'cities', lineId: 'abc' }, ctx, registry)
    assert.deepEqual(await spec.load(), { data: { nom: 'Rennes' }, version: undefined })
    assert.equal(new URL(calls[0].url).pathname, '/v1/collections/cities/lines/abc')
  })

  it('makes no request when there is no readOperation — a create', async () => {
    const { calls, ctx, registry } = harness()
    const op = resolveOperationById(doc, 'updateLine')!
    op.agent.editor = { schemaOperation: 'readSchema' }
    const ops = resolveEditorOperations(op, doc)
    const spec: any = buildSessionSpec(ops, { id: 'cities', lineId: 'abc' }, ctx, registry)
    assert.deepEqual(await spec.load(), { data: undefined, version: undefined })
    assert.equal(calls.length, 0)
  })

  it('fetches the schema with schemaParams applied and prepares it', async () => {
    const { calls, ctx, ops, registry } = harness()
    const spec: any = buildSessionSpec(ops, { id: 'cities', lineId: 'abc' }, ctx, registry)
    const { schema, version } = await spec.schema()
    assert.equal(schema.properties.nom.type, 'string')
    assert.equal(schema.prepared, true)
    assert.equal(typeof version, 'string')
    const url = new URL(calls[0].url)
    assert.equal(url.pathname, '/v1/collections/cities/schema')
    assert.equal(url.searchParams.get('mimeType'), 'application/schema+json')
  })

  it('never sends an arrays parameter', async () => {
    const { calls, ctx, ops, registry } = harness()
    const spec: any = buildSessionSpec(ops, { id: 'cities', lineId: 'abc' }, ctx, registry)
    await spec.schema()
    assert.equal(new URL(calls[0].url).searchParams.has('arrays'), false)
  })

  it('hands two sessions over the same collection the same schema function', () => {
    const { ctx, ops, registry } = harness()
    const a: any = buildSessionSpec(ops, { id: 'cities', lineId: 'abc' }, ctx, registry)
    const b: any = buildSessionSpec(ops, { id: 'cities', lineId: 'zzz' }, ctx, registry)
    assert.equal(a.schema, b.schema, 'same collection must share one closure, or the layout recompiles per line')
  })

  it('hands two collections different schema functions', () => {
    const { ctx, ops, registry } = harness()
    const a: any = buildSessionSpec(ops, { id: 'cities', lineId: 'abc' }, ctx, registry)
    const b: any = buildSessionSpec(ops, { id: 'autre', lineId: 'abc' }, ctx, registry)
    assert.notEqual(a.schema, b.schema)
  })

  it('shares one schema function, and one compiled layout, between records whose schema is the same', async () => {
    const { ctx, ops, registry } = harness()
    const a: any = buildSessionSpec(ops, { id: 'cities', lineId: 'abc' }, ctx, registry)
    const b: any = buildSessionSpec(ops, { id: 'autre', lineId: 'abc' }, ctx, registry)
    assert.notEqual(a.schema, b.schema, 'the requests differ')
    const sharedA = await registry.shared(a.schema)
    const sharedB = await registry.shared(b.schema)
    assert.equal(sharedA, sharedB, 'the same content must compile once, whatever the record')
    assert.deepEqual(await sharedA(), await a.schema())
    const { resolveCompiledLayout } = await import('@json-layout/agents')
    assert.equal(await resolveCompiledLayout({ schema: sharedA }), await resolveCompiledLayout({ schema: sharedB }))
  })

  it('compiles a form with the ajv options its schema declares for vjsf, and nothing else of them', () => {
    assert.deepEqual(declaredCompileOptions({ type: 'object', 'x-vjsf': { ajvOptions: { discriminator: true }, xI18n: true, pluginsImports: ['x'] } }), { ajvOptions: { discriminator: true } })
    assert.equal(declaredCompileOptions({ type: 'object' }), undefined)
    assert.equal(declaredCompileOptions({ type: 'object', 'x-vjsf': { xI18n: true } }), undefined)
    assert.equal(declaredCompileOptions({ type: 'object', 'x-vjsf': { ajvOptions: 'no' } }), undefined)
  })

  it('validates a discriminated union through one branch with the declared options', async () => {
    const branch = (type: string) => ({ type: 'object', required: ['type'], properties: { type: { const: type }, v: { type: 'string', minLength: 2 } } })
    const schema = { type: 'object', 'x-vjsf': { ajvOptions: { discriminator: true } }, properties: { el: { type: 'object', discriminator: { propertyName: 'type' }, oneOf: ['a', 'b', 'c'].map(branch) } } }
    const { resolveCompiledLayout } = await import('@json-layout/agents')
    const compiled: any = await resolveCompiledLayout({ schema: async () => schema, compileOptions: declaredCompileOptions(schema) })
    assert.equal(compiled.options.ajv.opts.discriminator, true)
    const validate = compiled.validates[compiled.mainTree]
    assert.equal(validate({ el: { type: 'b', v: 'ok' } }), true)
    assert.equal(validate({ el: { type: 'b', v: 'x' } }), false)
    // one branch's errors only, not one per branch of the union
    assert.ok(validate.errors.every((e: any) => !String(e.schemaPath).includes('/oneOf/0') && !String(e.schemaPath).includes('/oneOf/2')), JSON.stringify(validate.errors))
  })

  it('keeps apart the schema functions of different schemas', async () => {
    const one = harness()
    const two = harness({ schema: { type: 'object', properties: { autre: { type: 'string' } } } })
    const a: any = buildSessionSpec(one.ops, { id: 'cities', lineId: 'abc' }, one.ctx, one.registry)
    const b: any = buildSessionSpec(two.ops, { id: 'autre', lineId: 'abc' }, two.ctx, one.registry)
    assert.notEqual(await one.registry.shared(a.schema), await one.registry.shared(b.schema))
  })

  it('reports a version that changes when the schema changes', async () => {
    const one = harness()
    const two = harness({ schema: { type: 'object', properties: { autre: { type: 'string' } } } })
    const specA: any = buildSessionSpec(one.ops, { id: 'cities', lineId: 'abc' }, one.ctx, one.registry)
    const specB: any = buildSessionSpec(two.ops, { id: 'cities', lineId: 'abc' }, two.ctx, two.registry)
    assert.notEqual((await specA.schema()).version, (await specB.schema()).version)
  })

  it('saves the whole document through the write operation', async () => {
    const { calls, ctx, ops, registry } = harness()
    const spec: any = buildSessionSpec(ops, { id: 'cities', lineId: 'abc' }, ctx, registry)
    await spec.save({ nom: 'Brest' }, {})
    const put = calls.find(c => c.method === 'PUT')!
    assert.equal(new URL(put.url).pathname, '/v1/collections/cities/lines/abc')
    assert.equal(put.body, JSON.stringify({ nom: 'Brest' }))
  })

  it('reports an API error rather than swallowing it', async () => {
    const ctx = { doc, baseUrl: 'https://api.test/v1', locale: 'en', prepareSchema: (schema: any) => schema, fetch: (async () => new Response('nope', { status: 403 })) as unknown as typeof globalThis.fetch }
    const ops = resolveEditorOperations(resolveOperationById(doc, 'updateLine')!, doc)
    const spec: any = buildSessionSpec(ops, { id: 'cities', lineId: 'abc' }, ctx, createSchemaRegistry())
    await assert.rejects(() => spec.save({ nom: 'Brest' }, {}), /403/)
  })

  it('a save answered not modified is a save without change', async () => {
    const ctx = { doc, baseUrl: 'https://api.test/v1', locale: 'en', prepareSchema: (schema: any) => schema, fetch: (async () => new Response(null, { status: 304 })) as unknown as typeof globalThis.fetch }
    const ops = resolveEditorOperations(resolveOperationById(doc, 'updateLine')!, doc)
    let unchecked = 0
    const spec: any = buildSessionSpec(ops, { id: 'cities', lineId: 'abc' }, ctx, createSchemaRegistry(), () => { unchecked++ })
    assert.deepEqual(await spec.save({ nom: 'Rennes' }, {}), { data: { nom: 'Rennes' }, version: undefined })
    assert.equal(unchecked, 0)
  })

  it('carries the localized title', () => {
    const { ctx, ops, registry } = harness()
    const spec: any = buildSessionSpec(ops, { id: 'cities', lineId: 'abc' }, ctx, registry)
    assert.equal(spec.title, 'Edit a record')
    assert.equal(spec.prefixName, 'form_')
  })
})
