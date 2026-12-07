import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server as HttpServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { z } from 'zod'
import { load } from '../src/load.ts'
import type { ToolSet } from '../src/types.ts'
import { createMcpServer, createMcpHttpHandler } from '../src/adapters/mcp.ts'
import { instructions, toMcpServer } from '../src/adapters/server.ts'
import { PREVIEW_META } from '../src/preview/tool.ts'

const petstore = JSON.parse(await readFile(new URL('./fixtures/petstore.json', import.meta.url), 'utf8'))
const upstream: Request[] = []
const fetchFn = (async (input: RequestInfo | URL) => {
  const req = input as Request
  upstream.push(req)
  if (req.url.includes('/pets/')) return new Response('# Rex', { headers: { 'content-type': 'text/markdown' } })
  return new Response(JSON.stringify({ total: 1, results: [{ id: 'p1', name: 'Rex' }] }), { headers: { 'content-type': 'application/json' } })
}) as typeof fetch
const INFO = { name: 'test', version: '0.0.0' }
const SkillsList = z.object({ skills: z.array(z.any()), ttlMs: z.number().optional(), cacheScope: z.string().optional() }).passthrough()

async function inMemory (given?: ToolSet) {
  const toolSet = given ?? await load(petstore, { fetch: fetchFn })
  const server = await createMcpServer(toolSet, INFO)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'client', version: '0.0.0' })
  await client.connect(clientTransport)
  return { client, toolSet }
}

describe('mcp adapter over a tool set (in-memory, 2025 era)', () => {
  it('lists tools with schemas, annotations, examples and instructions', async () => {
    const { client, toolSet } = await inMemory()
    assert.equal(client.getInstructions(), instructions(toolSet))
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map(t => t.name), ['list_pets', 'create_pet', 'get_pet'])
    assert.equal(tools[0].inputSchema.type, 'object')
    assert.deepEqual(tools[0].annotations, { readOnlyHint: true, destructiveHint: false })
    assert.deepEqual(tools[0]._meta, { 'anthropic/inputExamples': [{ query: 'rex', size: 5 }] })
    assert.deepEqual(client.getServerCapabilities()?.extensions, { 'io.modelcontextprotocol/skills': {} })
  })
  it('lists a tool\'s own meta beside its examples', async () => {
    const tool = {
      name: 'form_setData',
      description: 'Sets fields.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: false },
      examples: [{ data: {} }],
      meta: { [PREVIEW_META]: { tool: 'preview_change' } },
      execute: async () => ({ text: 'ok' })
    }
    const { client } = await inMemory({ tools: [tool], skills: [], guides: [] })
    const { tools } = await client.listTools()
    assert.deepEqual(tools[0]._meta, { 'anthropic/inputExamples': [{ data: {} }], 'data-fair/preview': { tool: 'preview_change' } })
  })
  it('calls tools, reports validation errors and unknown tools as isError', async () => {
    const { client } = await inMemory()
    const ok: any = await client.callTool({ name: 'list_pets', arguments: { query: 'rex' } })
    assert.match(ok.content[0].text, /\| p1 \| Rex \|/)
    const md: any = await client.callTool({ name: 'get_pet', arguments: { id: 'p1' } })
    assert.equal(md.content[0].text, '# Rex')
    const bad: any = await client.callTool({ name: 'list_pets', arguments: { size: 999 } })
    assert.equal(bad.isError, true)
    const nope: any = await client.callTool({ name: 'nope', arguments: {} })
    assert.equal(nope.isError, true)
  })
  it('serves skills as resources and through skills/list + skills/get, digest matching the bytes', async () => {
    const { client } = await inMemory()
    const { resources } = await client.listResources()
    assert.deepEqual(resources.map(r => [r.uri, r.mimeType]), [['skill://workflow/SKILL.md', 'text/markdown'], ['skill://editing/SKILL.md', 'text/markdown']])
    const listed = await client.request({ method: 'skills/list', params: {} }, SkillsList)
    const entry = listed.skills[0]
    assert.deepEqual(entry.frontmatter, { name: 'workflow', description: 'Start with list_pets, then get_pet.' })
    assert.equal(listed.ttlMs, 300000)
    const read = await client.readResource({ uri: entry.uri })
    const text = (read.contents[0] as any).text as string
    assert.match(text, /^---\nname: workflow\n/)
    assert.deepEqual(entry.resources, [{ uri: entry.uri, digest: 'sha256:' + createHash('sha256').update(text).digest('hex'), size: Buffer.byteLength(text) }])
    const got = await client.request({ method: 'skills/get', params: { uri: entry.uri } }, z.object({ skill: z.any() }).passthrough())
    assert.deepEqual(got.skill, entry)
    await assert.rejects(client.request({ method: 'skills/get', params: { uri: 'skill://nope/SKILL.md' } }, z.any()), (err: any) => err.code === -32602)
    await assert.rejects(client.readResource({ uri: 'skill://nope/SKILL.md' }), (err: any) => err.code === -32602)
  })
  it('serves a skill\'s attached resources', async () => {
    const base = await load(petstore, { fetch: fetchFn })
    const text = '{"a":1}'
    const skill = { name: 'obs', description: 'Observe.', body: 'Do it.', digest: 'sha256:x', resources: [{ path: 'templates/page.json', mimeType: 'application/json', text }] }
    const { client } = await inMemory({ ...base, skills: [skill] })
    const listed = await client.request({ method: 'skills/list', params: {} }, SkillsList)
    const entry = listed.skills[0]
    assert.deepEqual(entry.resources.map((r: any) => r.uri), ['skill://obs/SKILL.md', 'skill://obs/templates/page.json'])
    assert.equal(entry.resources[1].size, 7)
    assert.equal(entry.resources[1].digest, 'sha256:' + createHash('sha256').update(text).digest('hex'))
    const got = await client.request({ method: 'skills/get', params: { uri: entry.uri } }, z.object({ skill: z.any() }).passthrough())
    assert.deepEqual(got.skill, entry)
    const read = await client.readResource({ uri: 'skill://obs/templates/page.json' })
    assert.deepEqual(read.contents, [{ uri: 'skill://obs/templates/page.json', mimeType: 'application/json', text }])
    const { resources } = await client.listResources()
    assert.deepEqual(resources.map(r => r.uri), ['skill://obs/SKILL.md'])
    await assert.rejects(client.readResource({ uri: 'skill://obs/../obs/SKILL.md' }), (err: any) => err.code === -32602)
    await assert.rejects(client.readResource({ uri: 'skill://obs/templates/missing.json' }), (err: any) => err.code === -32602)
  })
  it('lists a skill\'s activation in its skills/list frontmatter', async () => {
    const base = await load(petstore, { fetch: fetchFn })
    const skill = { name: 'opt', description: 'Opt.', body: 'Do it.', digest: 'sha256:x', activation: 'opt-in' as const }
    const { client } = await inMemory({ ...base, skills: [skill] })
    const listed = await client.request({ method: 'skills/list', params: {} }, SkillsList)
    assert.deepEqual(listed.skills[0].frontmatter, { name: 'opt', description: 'Opt.', metadata: { activation: 'opt-in' } })
  })
  it('reads a skill\'s own SKILL.md before any attached resource at the same uri', async () => {
    const base = await load(petstore, { fetch: fetchFn })
    // skill `a`'s file x/SKILL.md has the uri of the SKILL.md of a caller's skill named `a/x`.
    const a = { name: 'a', description: 'A.', body: 'A.', digest: 'sha256:x', resources: [{ path: 'x/SKILL.md', mimeType: 'text/markdown', text: 'shadow' }] }
    const ax = { name: 'a/x', description: 'AX.', body: 'Real AX.', digest: 'sha256:y' }
    const { client } = await inMemory({ ...base, skills: [a, ax] })
    const read = await client.readResource({ uri: 'skill://a/x/SKILL.md' })
    assert.match((read.contents[0] as any).text, /Real AX\./)
  })
  it('lists a skill whose body failed as a resource that answers an error, and leaves it out of skills/list', async () => {
    const toolSet = await load({
      ...structuredClone(petstore),
      servers: [{ url: 'https://api.test/v1' }],
      'x-agent': { ...petstore['x-agent'], skills: [{ name: 'ok', description: 'Fine.' }, { name: 'gone', description: 'Broken.', href: 'gone.md' }] }
    }, { fetch: (async () => new Response('no', { status: 404 })) as unknown as typeof fetch })
    const { client } = await inMemory(toolSet)
    const { resources } = await client.listResources()
    assert.deepEqual(resources.map(r => r.uri), ['skill://ok/SKILL.md', 'skill://gone/SKILL.md'])
    const listed = await client.request({ method: 'skills/list', params: {} }, SkillsList)
    assert.deepEqual(listed.skills.map((s: any) => s.frontmatter.name), ['ok'])
    await assert.rejects(client.readResource({ uri: 'skill://gone/SKILL.md' }), (err: any) => /HTTP 404 \(https:\/\/api\.test\/v1\/gone\.md\)/.test(err.message))
    await assert.rejects(client.request({ method: 'skills/get', params: { uri: 'skill://gone/SKILL.md' } }, z.any()), (err: any) => err.code === -32602)
  })
})

describe('mcp adapter over HTTP (both eras)', () => {
  let http: HttpServer
  let url: URL
  let all: ToolSet
  let current: ToolSet
  let handler: ReturnType<typeof createMcpHttpHandler>
  const contexts: (Request | undefined)[] = []

  before(async () => {
    all = current = await load(petstore, { fetch: fetchFn })
    handler = createMcpHttpHandler(() => current, INFO, {
      context: (request) => { contexts.push(request); return { headers: { cookie: request?.headers.get('cookie') ?? '' }, identity: request?.headers.get('cookie') ?? undefined } },
      cacheTtlMs: 60_000
    })
    http = createServer(toNodeHandler(handler))
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
    url = new URL(`http://127.0.0.1:${(http.address() as any).port}/mcp`)
  })
  after(() => http.close())

  const connect = async (mode: 'legacy' | 'auto', target = url, headers: Record<string, string> = {}, listChanged?: () => void) => {
    const client = new Client({ name: 'c', version: '0' }, {
      versionNegotiation: { mode },
      ...(listChanged ? { listChanged: { tools: { debounceMs: 0, onChanged: () => listChanged() } } } : {})
    })
    await client.connect(new StreamableHTTPClientTransport(target, { requestInit: { headers } }))
    return client
  }

  it('serves a 2025 client unchanged', async () => {
    const client = await connect('legacy')
    assert.equal(client.getProtocolEra(), 'legacy')
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map(t => t.name), ['list_pets', 'create_pet', 'get_pet'])
    await client.close()
  })
  it('serves a 2026-07-28 client with cache hints', async () => {
    const client = await connect('auto')
    assert.equal(client.getProtocolEra(), 'modern')
    const list = await client.listTools()
    assert.equal(list.ttlMs, 60_000)
    assert.equal(list.cacheScope, 'private')
    assert.equal(client.getInstructions(), instructions(all))
    await client.close()
  })
  it('hands the request to the context hook and forwards the derived headers upstream', async () => {
    upstream.length = 0
    const client = await connect('auto', url, { cookie: 'id_token=abc' })
    await client.callTool({ name: 'list_pets', arguments: {} })
    assert.equal(upstream.at(-1)!.headers.get('cookie'), 'id_token=abc')
    assert.ok(contexts.some(r => r?.headers.get('cookie') === 'id_token=abc'))
    await client.close()
  })
  it('notifies a modern client when its owner says the set changed', async () => {
    let fired = () => {}
    const changed = new Promise<void>(resolve => { fired = resolve })
    const client = await connect('auto', url, {}, () => fired())
    await client.listTools()
    current = { ...all, tools: all.tools.filter(t => t.name !== 'create_pet') }
    handler.notify.toolsChanged()
    await Promise.race([changed, new Promise((_resolve, reject) => setTimeout(() => reject(new Error('no tools/list_changed within 2s')), 2000))])
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map(t => t.name), ['list_pets', 'get_pet'])
    current = all
    await client.close()
  })
})

describe('mcp adapter with a request-dependent source', () => {
  it('picks the source per request and leaves change notifications to the caller', async () => {
    const all = await load(petstore, { fetch: fetchFn })
    const readOnly: ToolSet = { ...all, tools: all.tools.filter(t => t.annotations?.readOnlyHint) }
    const handler = createMcpHttpHandler((request) => new URL(request!.url).pathname.endsWith('/read') ? readOnly : all, INFO)
    const http = createServer(toNodeHandler(handler))
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
    const port = (http.address() as any).port
    try {
      for (const [path, names] of [['/mcp', ['list_pets', 'create_pet', 'get_pet']], ['/read', ['list_pets', 'get_pet']]] as const) {
        const client = new Client({ name: 'c', version: '0' }, { versionNegotiation: { mode: 'auto' } })
        await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${path}`)))
        assert.deepEqual((await client.listTools()).tools.map(t => t.name), names)
        await client.close()
      }
      assert.equal(typeof handler.notify.toolsChanged, 'function')
    } finally {
      http.close()
    }
  })
})

const files = JSON.parse(await readFile(new URL('./fixtures/files.json', import.meta.url), 'utf8'))

describe('mcp adapter — files', () => {
  it('sends a resource_link after the text block', async () => {
    upstream.length = 0
    const { client } = await inMemory(await load(files, { fetch: fetchFn }))
    const res: any = await client.callTool({ name: 'export_lines', arguments: { id: 'c1' } })
    const uri = 'https://files.example/api/collections/c1/lines?format=csv'
    assert.deepEqual(res.content, [
      { type: 'text', text: `File c1-lines.csv (text/csv), not downloaded by this tool: ${uri}` },
      { type: 'resource_link', uri, name: 'c1-lines.csv', mimeType: 'text/csv' }
    ])
    assert.equal(upstream.some(r => r.url.includes('/lines')), false)
  })
  it('lists file inputs with their x-mcp-file marker when a file store is configured', async () => {
    const { client } = await inMemory(await load(files, { fetch: fetchFn, files: { urlPrefixes: ['https://s3.test/bucket/'] } }))
    const { tools } = await client.listTools()
    const create = tools.find(t => t.name === 'create_collection')!
    assert.deepEqual((create.inputSchema.properties as any).file['x-mcp-file'], { accept: ['text/csv', 'application/vnd.ms-excel'], maxSize: 104857600 })
  })
})

describe('mcp adapter — per-request servers', () => {
  // fromJsonSchema compiles on the SDK's process-wide Ajv, which caches every schema object it is
  // given: a schema built per server would add a compiled validator per request, for good.
  it('registers the skills methods with the same params schemas on every server', async () => {
    const toolSet = await load(petstore, { fetch: fetchFn })
    const paramsOf = () => {
      const params = new Map<string, unknown>()
      const server = { setRequestHandler: (method: string, ...rest: unknown[]) => { if (rest.length === 2) params.set(method, (rest[0] as { params: unknown }).params) } }
      toMcpServer(toolSet, server as any)
      return params
    }
    const first = paramsOf()
    const second = paramsOf()
    assert.deepEqual([...first.keys()].sort(), ['skills/get', 'skills/list'])
    for (const [method, schema] of first) assert.equal(second.get(method), schema, method)
  })
})
