'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { sourceUrl, changedFields } = require('../scripts/spec-source')
const { parseSpecJson } = require('../src/apiSpec')
const spec = require('../src/spec.json')
const source = require('../src/spec-source.json')

test('the bundled SDK records an immutable app source', () => {
  assert.match(sourceUrl(source), /^https:\/\/raw\.githubusercontent\.com\/Otzaria\/otzaria\/[a-f0-9]{40}\/docs\/plugin-sdk\/spec\.json$/)
  assert.throws(() => sourceUrl({ ...source, commit: 'dev' }), /Invalid SDK source/)
  assert.throws(() => sourceUrl({ ...source, repository: 'example/other' }), /Invalid SDK source/)
})

test('drift detects new, removed, and changed nested contract fields', () => {
  assert.deepEqual(changedFields({ a: { one: 1, two: 2 } }, { a: { two: 2, one: 1 } }), [])
  assert.deepEqual(changedFields(spec, { ...spec, versions: { ...spec.versions, strictNetworkPermissions: '9.0.0' } }), ['versions'])
  assert.deepEqual(changedFields(spec, { ...spec, designRules: { ...spec.designRules, hints: { radiusPx: 'changed' } } }), ['designRules'])
  assert.deepEqual(changedFields(spec, { ...spec, futureRule: ['value'] }), ['futureRule'])
  const removed = { ...spec }
  delete removed.designRules
  assert.deepEqual(changedFields(spec, removed), ['designRules'])
})

test('invalid typed data cannot replace the bundled SDK', () => {
  assert.throws(() => parseSpecJson({ ...spec, permissions: [...spec.permissions, 42] }), /non-string/)
  assert.throws(() => parseSpecJson({ ...spec, methodPermissions: { example: false } }), /non-string/)
  assert.throws(() => parseSpecJson({ ...spec, settings: {} }), /settings policy/)
  assert.throws(() => parseSpecJson({ ...spec, settings: { ...spec.settings, blockedKeys: null } }), /blockedKeys/)
})
