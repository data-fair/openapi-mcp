import { test } from 'node:test'
import assert from 'node:assert/strict'
import { diffValues, PREVIEW_MAX_CHARS } from '../src/preview/diff.ts'

test('an appended line is one + line', () => {
  const r = diffValues({ c: 'a\nb\nc\nd\ne\nf' }, { c: 'a\nb\nc\nd\ne\nf\ng' })
  assert.deepEqual(r.changes, [{ path: '/c', kind: 'text', lines: [{ op: '+', text: 'g' }], unchanged: 6 }])
  assert.deepEqual(r.lines, { added: 1, removed: 0, unchanged: 6 })
  assert.deepEqual(r.fields, { changed: 1, added: 0, removed: 0 })
})

test('a reorder shows removed and added lines', () => {
  const r = diffValues({ c: 'b\na\nc' }, { c: 'a\nb\nc' })
  assert.ok(r.lines.added >= 1 && r.lines.removed >= 1)
})

test('scalars are old and new, with the schema title', () => {
  const r = diffValues({ t: { size: 1 } }, { t: { size: 2 } }, { properties: { t: { properties: { size: { title: 'Size' } } } } })
  assert.deepEqual(r.changes, [{ path: '/t/size', title: 'Size', kind: 'value', before: 1, after: 2 }])
})

test('added and removed fields', () => {
  const r = diffValues({ a: 1 }, { b: 2 })
  assert.deepEqual(r.fields, { changed: 0, added: 1, removed: 1 })
  assert.deepEqual(r.changes, [
    { path: '/a', kind: 'value', before: 1 },
    { path: '/b', kind: 'value', after: 2 }
  ])
})

test('an inserted array item is one added item', () => {
  const r = diffValues({ l: [{ k: 1 }, { k: 3 }] }, { l: [{ k: 1 }, { k: 2 }, { k: 3 }] })
  assert.deepEqual(r.changes, [{ path: '/l', kind: 'items', added: [{ k: 2 }], removed: [], unchanged: 2 }])
})

test('readOnly fields are left out', () => {
  const r = diffValues({ _html: '<p>a</p>', c: 'a' }, { c: 'a' }, { properties: { _html: { readOnly: true } } })
  assert.equal(r.changes.length, 0)
})

test('equal values give no change', () => {
  assert.equal(diffValues({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }).changes.length, 0)
})

test('short single-line strings are values', () => {
  const r = diffValues({ s: 'a' }, { s: 'b' })
  assert.deepEqual(r.changes, [{ path: '/s', kind: 'value', before: 'a', after: 'b' }])
})

test('a long value is cut to its head', () => {
  const r = diffValues({ o: { x: 'y'.repeat(5000) } }, { o: { x: 'z'.repeat(5000) } })
  assert.equal(r.cut, true)
  const c = r.changes[0] as any
  assert.equal(c.cut, true)
  assert.ok(JSON.stringify(c).length < 4000)
})

test('a 200 kB text change is capped and counted', () => {
  const big = Array.from({ length: 20000 }, (_, i) => `line ${i}`).join('\n')
  const started = Date.now()
  const r = diffValues({ c: big }, { c: big.replaceAll('line', 'row') })
  assert.ok(Date.now() - started < 2000)
  assert.equal(r.cut, true)
  assert.ok(JSON.stringify(r.changes).length <= PREVIEW_MAX_CHARS + 500)
  assert.equal(r.lines.added, 20000)
})

test('two edits far apart in a long text stay two edits', () => {
  const lines = Array.from({ length: 3000 }, (_, i) => `line ${i}`)
  const edited = [...lines]
  edited[10] = 'first edit'
  edited[2990] = 'last edit'
  const r = diffValues({ c: lines.join('\n') }, { c: edited.join('\n') })
  assert.deepEqual(r.lines, { added: 2, removed: 2, unchanged: 2998 })
  assert.deepEqual((r.changes[0] as any).lines, [
    { op: '-', text: 'line 10' }, { op: '+', text: 'first edit' },
    { op: '-', text: 'line 2990' }, { op: '+', text: 'last edit' }
  ])
})

test('a long list with items inserted far apart counts every other item unchanged', () => {
  const items = Array.from({ length: 3000 }, (_, i) => ({ k: i }))
  const after = [{ k: -1 }, ...items, { k: 3000 }]
  const r = diffValues({ l: items }, { l: after })
  assert.deepEqual(r.changes, [{ path: '/l', kind: 'items', added: [{ k: -1 }, { k: 3000 }], removed: [], unchanged: 3000 }])
})

// a whole page written at once: too many blocks to show whole, each one shown as an outline (its type, the head of its
// texts, every link it holds, nested ones included) rather than the list cut after the first blocks
test('added items too large to show whole are outlined, every item and every link kept', () => {
  const block = (i: number) => ({
    uuid: `b${i}`,
    type: i % 2 ? 'text' : 'card',
    content: `Paragraph ${i} `.repeat(30),
    ...(i % 2 ? {} : { link: { href: `https://example.org/page-${i}` }, children: [{ type: 'button', label: 'Go', href: `/inner-${i}` }] })
  })
  const r = diffValues({ elements: [] }, { elements: Array.from({ length: 11 }, (_, i) => block(i)) })
  const c = r.changes[0] as any
  assert.equal(c.kind, 'items')
  assert.equal(c.added.length, 11, 'every block')
  assert.equal(c.cut, undefined)
  assert.equal(r.cut, false)
  assert.ok(c.added.every((a: unknown) => typeof a === 'string'), 'outlines')
  assert.match(c.added[0], /^card: Paragraph 0 /)
  assert.match(c.added[0], /https:\/\/example\.org\/page-0/)
  assert.match(c.added[0], /\/inner-0/)
  assert.match(c.added[10], /https:\/\/example\.org\/page-10/)
  assert.match(c.added[1], /^text: Paragraph 1 /)
  // whole items when they fit
  const small = diffValues({ l: [] }, { l: [{ type: 'text', content: 'a' }] })
  assert.deepEqual((small.changes[0] as any).added, [{ type: 'text', content: 'a' }])
})

test('the list is dropped past the preview cap, counts still cover all', () => {
  const before: Record<string, string> = {}
  const after: Record<string, string> = {}
  for (let i = 0; i < 100; i++) { before['k' + i] = 'a'.repeat(100); after['k' + i] = 'b'.repeat(100) }
  const r = diffValues(before, after)
  assert.equal(r.cut, true)
  assert.equal(r.fields.changed, 100)
  assert.ok(r.changes.length < 100)
})

const pageSchema = {
  $defs: {
    text: { type: 'object', title: 'Text block', properties: { type: { const: 'text' }, content: { type: 'string', title: 'Content' }, _html: { type: 'string', readOnly: true } } },
    image: { type: 'object', properties: { type: { const: 'image' }, url: { type: 'string', title: 'Url' } } }
  },
  properties: {
    elements: { type: 'array', title: 'Elements', items: { oneOf: [{ $ref: '#/$defs/text' }, { $ref: '#/$defs/image' }] } }
  }
}

test('one block gaining a line is one text change inside the item, readOnly ignored', () => {
  const r = diffValues(
    { elements: [{ type: 'image', url: 'u' }, { type: 'text', content: 'a\nb', _html: '<p>a</p>' }] },
    { elements: [{ type: 'image', url: 'u' }, { type: 'text', content: 'a\nb\nc', _html: '<p>a b c</p>' }] },
    pageSchema
  )
  assert.deepEqual(r.changes, [{ path: '/elements/1/content', title: 'Content', kind: 'text', lines: [{ op: '+', text: 'c' }], unchanged: 2 }])
})

test('readOnly inside items does not make an item differ or show in added items', () => {
  const same = diffValues({ elements: [{ type: 'text', content: 'a', _html: 'x' }] }, { elements: [{ type: 'text', content: 'a', _html: 'y' }] }, pageSchema)
  assert.equal(same.changes.length, 0)
  const ins = diffValues({ elements: [] }, { elements: [{ type: 'text', content: 'a', _html: 'y' }] }, pageSchema)
  assert.deepEqual(ins.changes, [{ path: '/elements', title: 'Elements', kind: 'items', added: [{ type: 'text', content: 'a' }], removed: [], unchanged: 0 }])
})

test('titles and readOnly through allOf, anyOf and a $ref cycle', () => {
  const s = {
    $defs: { loop: { $ref: '#/$defs/loop' } },
    allOf: [{ properties: { a: { title: 'A' }, r: { readOnly: true } } }, { properties: { b: { $ref: '#/$defs/loop' } } }]
  }
  const r = diffValues({ a: 1, r: 1, b: 1 }, { a: 2, r: 2, b: 2 }, s)
  assert.deepEqual(r.changes, [
    { path: '/a', title: 'A', kind: 'value', before: 1, after: 2 },
    { path: '/b', kind: 'value', before: 1, after: 2 }
  ])
  const any = diffValues({ x: 1 }, { x: 2 }, { anyOf: [{ properties: { x: { title: 'X' } } }] })
  assert.equal((any.changes[0] as any).title, 'X')
})

test('a block replaced by a block of another type stays an items change', () => {
  const r = diffValues({ elements: [{ type: 'text', content: 'a' }] }, { elements: [{ type: 'image', url: 'u' }] }, pageSchema)
  assert.equal(r.changes.length, 1)
  assert.equal(r.changes[0].kind, 'items')
})

test('a re-sorted menu is a reorder, not a rename', () => {
  const m = (title: string) => ({ title, href: '/' + title })
  const r = diffValues({ menu: [m('Accueil'), m('Contact'), m('Données')] }, { menu: [m('Accueil'), m('Données'), m('Contact'), m('Agenda')] })
  assert.equal(r.changes.length, 1)
  assert.equal(r.changes[0].kind, 'items')
  const r2 = diffValues({ menu: [m('Accueil'), m('Contact'), m('Données')] }, { menu: [m('Accueil'), m('Agenda'), m('Contact')] })
  assert.ok(r2.changes.every(c => c.kind === 'items'))
})

test('a block with two keys changed at once stays an items change', () => {
  const r = diffValues({ elements: [{ type: 'text', title: 'a', content: 'x' }] }, { elements: [{ type: 'text', title: 'b', content: 'y' }] }, pageSchema)
  assert.equal(r.changes.length, 1)
  assert.equal(r.changes[0].kind, 'items')
})

// an item's identifier (uuid, id, _id) names it: the same one at the same place is that item edited, its keys' changes
// listed, however many changed (a title realigned on a model: centered, bold and anchor at once)
test('items sharing an identifier at the same place are one edited item, whatever changed', () => {
  const before = { elements: [{ uuid: 'a1', type: 'text', title: 'a', content: 'x' }, { uuid: 'a2', type: 'text', content: 'k' }] }
  const after = { elements: [{ uuid: 'a1', type: 'text', title: 'b', content: 'y', mb: 6 }, { uuid: 'a2', type: 'text', content: 'k' }] }
  const r = diffValues(before, after, pageSchema)
  assert.deepEqual(r.changes.map(c => [c.path, c.kind]), [['/elements/0/title', 'value'], ['/elements/0/content', 'value'], ['/elements/0/mb', 'value']])
  for (const id of ['id', '_id']) {
    const named = diffValues({ l: [{ [id]: 1, a: 1, b: 1 }] }, { l: [{ [id]: 1, a: 2, b: 2 }] })
    assert.deepEqual(named.changes.map(c => c.path), ['/l/0/a', '/l/0/b'], id)
  }
  // another identifier at that place is another item
  const other = diffValues({ elements: [{ uuid: 'a1', type: 'text', content: 'x' }] }, { elements: [{ uuid: 'b9', type: 'text', content: 'x' }] }, pageSchema)
  assert.equal(other.changes[0].kind, 'items')
})

test('a list item gaining or losing one field reads as that field\'s change', () => {
  const before = { elements: [{ type: 'title', content: 'Hello' }, { type: 'text', content: 'a' }] }
  const after = { elements: [{ type: 'title', content: 'Hello', titleSize: 'h3' }, { type: 'text', content: 'a' }] }
  const added = diffValues(before, after, pageSchema)
  assert.deepEqual(added.changes.map(c => ({ ...c, title: undefined })), [{ path: '/elements/0/titleSize', title: undefined, kind: 'value', after: 'h3' }])
  const removed = diffValues(after, before, pageSchema)
  assert.deepEqual(removed.changes.map(c => ({ ...c, title: undefined })), [{ path: '/elements/0/titleSize', title: undefined, kind: 'value', before: 'h3' }])
  // a field gained along with another changed is not one field's change
  const two = diffValues(before, { elements: [{ type: 'title', content: 'Bye', titleSize: 'h3' }, { type: 'text', content: 'a' }] }, pageSchema)
  assert.equal(two.changes.length, 1)
  assert.equal(two.changes[0].kind, 'items')
})

test('an edit of one scalar item is a value change at its index', () => {
  const r = diffValues({ l: [1, 2, 3] }, { l: [1, 5, 3] })
  assert.deepEqual(r.changes, [{ path: '/l/1', kind: 'value', before: 2, after: 5 }])
})

/** page elements, as a portals page schema has them: a oneOf of blocks told apart by a const `type` */
const PAGE = {
  type: 'object',
  properties: {
    elements: { title: 'Elements', type: 'array', items: { $ref: '#/$defs/element' } }
  },
  $defs: {
    element: { oneOf: [{ $ref: '#/$defs/element-title' }, { $ref: '#/$defs/element-text' }, { $ref: '#/$defs/element-tabs' }] },
    'element-title': {
      type: 'object',
      title: 'TitleElement',
      properties: {
        type: { const: 'title' },
        content: { type: 'string', title: 'Title text' },
        titleSize: { type: 'string', title: 'Title size', oneOf: [{ const: 'h2', title: 'Very large' }, { const: 'h3', title: 'Large' }] }
      }
    },
    'element-text': {
      type: 'object',
      title: 'TextElement',
      properties: { type: { const: 'text' }, content: { type: 'string', title: 'Text content' } }
    },
    'element-tabs': {
      type: 'object',
      title: 'TabsElement',
      properties: {
        type: { const: 'tabs' },
        tabs: { type: 'array', items: { type: 'object', properties: { title: { type: 'string', title: 'Tab title' }, children: { type: 'array', items: { $ref: '#/$defs/element' } } } } }
      }
    }
  }
}

test('a field under a oneOf takes its title from the branch its value matches', () => {
  const before = {
    elements: [
      { type: 'title', content: 'Hello', titleSize: 'h2' },
      { type: 'text', content: 'one' },
      { type: 'tabs', tabs: [{ title: 'A', children: [{ type: 'text', content: 'inner' }] }] }
    ]
  }
  const after = structuredClone(before)
  after.elements[0].titleSize = 'h3'
  after.elements[1].content = 'two'
  ;(after.elements[2] as any).tabs[0].children[0].content = 'inner two'
  const r = diffValues(before, after, PAGE)
  assert.deepEqual(r.changes.map(c => [c.path, c.title]), [
    ['/elements/0/titleSize', 'Title size'],
    ['/elements/1/content', 'Text content'],
    ['/elements/2/tabs/0/children/0/content', 'Text content']
  ])
})

test('without a const, the title is from the first branch the value validates against', () => {
  const schema = {
    type: 'object',
    properties: {
      v: {
        oneOf: [
          { type: 'object', required: ['url'], properties: { url: { type: 'string' }, label: { type: 'string', title: 'Link label' } } },
          { type: 'object', required: ['file'], properties: { file: { type: 'string' }, label: { type: 'string', title: 'File label' } } }
        ]
      }
    }
  }
  const r = diffValues({ v: { file: 'f', label: 'a' } }, { v: { file: 'f', label: 'b' } }, schema)
  assert.deepEqual(r.changes, [{ path: '/v/label', title: 'File label', kind: 'value', before: 'a', after: 'b' }])
})

test('a blank schema title is no title: a later one wins, else the change has none', () => {
  const schema = {
    $defs: { topics: { type: 'array', title: '', items: { type: 'object', properties: { id: { type: 'string' } } } } },
    type: 'object',
    properties: {
      topics: { $ref: '#/$defs/topics' },
      tags: { title: '  ', allOf: [{ $ref: '#/$defs/topics' }, { title: 'Tags' }] }
    }
  }
  const r = diffValues({}, { topics: [{ id: 'a' }], tags: [{ id: 'b' }] }, schema)
  assert.deepEqual(r.changes.map(c => [c.path, 'title' in c ? c.title : null]), [['/topics', null], ['/tags', 'Tags']])
})

test('a branch that is a definition carrying an $id validates, in every document reusing the $id', () => {
  const rootWith = (fileTitle: string) => {
    // a bundled document: the branch is the very object of its definition
    const file = { $id: 'https://schemas.test/file', type: 'object', required: ['file'], properties: { file: { type: 'string' }, label: { type: 'string', title: fileTitle } } }
    const link = { type: 'object', required: ['url'], properties: { url: { type: 'string' }, label: { type: 'string', title: 'Link label' } } }
    const other = { type: 'object', required: ['path'], properties: { path: { type: 'string' }, label: { type: 'string', title: 'Other label' } } }
    return { $defs: { file }, type: 'object', properties: { v: { oneOf: [other, link, file] } } }
  }
  const before = { v: { file: 'f', label: 'a' } }
  const after = { v: { file: 'f', label: 'b' } }
  assert.deepEqual(diffValues(before, after, rootWith('File label')).changes.map(c => c.title), ['File label'])
  // another document, the same $id with another content
  assert.deepEqual(diffValues(before, after, rootWith('Attachment label')).changes.map(c => c.title), ['Attachment label'])
})
