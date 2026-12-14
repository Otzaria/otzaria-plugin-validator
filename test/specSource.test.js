'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { sourceUrl, fetchText, changedFields } = require('../scripts/spec-source')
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

const API_URL = 'https://api.github.com/repos/Otzaria/otzaria/commits'
const RAW_URL = 'https://raw.githubusercontent.com/Otzaria/otzaria/dev/docs/plugin-sdk/spec.json'

function fakeResponse(status, body = '', headers = {}) {
  return { ok: status >= 200 && status < 300, status, text: async () => body, headers: new Map(Object.entries(headers)) }
}

function fakeFetch(...results) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    const next = results.shift()
    if (next instanceof Error) throw next
    return next
  }
  impl.calls = calls
  return impl
}

test('fetchText authenticates GitHub API calls only', async () => {
  const api = fakeFetch(fakeResponse(200, 'ok'))
  assert.equal(await fetchText(API_URL, { fetchImpl: api, token: 'secret', sleep: async () => {} }), 'ok')
  assert.equal(api.calls[0].init.headers.Authorization, 'Bearer secret')

  const raw = fakeFetch(fakeResponse(200, 'ok'))
  await fetchText(RAW_URL, { fetchImpl: raw, token: 'secret', sleep: async () => {} })
  assert.equal(raw.calls[0].init.headers.Authorization, undefined)

  const anonymous = fakeFetch(fakeResponse(200, 'ok'))
  await fetchText(API_URL, { fetchImpl: anonymous, token: '', sleep: async () => {} })
  assert.equal(anonymous.calls[0].init.headers.Authorization, undefined)
})

test('fetchText retries rate limits and network errors, then recovers', async () => {
  const delays = []
  const impl = fakeFetch(fakeResponse(403), new Error('network down'), fakeResponse(429, '', { 'retry-after': '7' }))
  await assert.rejects(
    fetchText(API_URL, { fetchImpl: impl, token: 't', sleep: async (ms) => { delays.push(ms) } }),
    /HTTP 429/
  )
  assert.equal(impl.calls.length, 3)
  assert.deepEqual(delays, [2000, 4000])

  const recovering = fakeFetch(fakeResponse(403), fakeResponse(200, 'done'))
  assert.equal(await fetchText(API_URL, { fetchImpl: recovering, token: 't', sleep: async () => {} }), 'done')
  assert.equal(recovering.calls.length, 2)
})

test('fetchText does not retry permanent errors', async () => {
  const impl = fakeFetch(fakeResponse(404))
  await assert.rejects(fetchText(RAW_URL, { fetchImpl: impl, sleep: async () => {} }), /HTTP 404/)
  assert.equal(impl.calls.length, 1)
})
