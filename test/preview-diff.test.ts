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

test('the list is dropped past the preview cap, counts still cover all', () => {
  const before: Record<string, string> = {}
  const after: Record<string, string> = {}
  for (let i = 0; i < 100; i++) { before['k' + i] = 'a'.repeat(100); after['k' + i] = 'b'.repeat(100) }
  const r = diffValues(before, after)
  assert.equal(r.cut, true)
  assert.equal(r.fields.changed, 100)
  assert.ok(r.changes.length < 100)
})
