'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const {
  analyzeApiUsage,
  buildFallbackSpec,
  buildManifest,
  mergeWithFallback,
} = require('../src')

function liveSpec(overrides = {}) {
  return {
    permissions: new Set(),
    apiMethods: new Set(),
    methodMinVersions: new Map(),
    methodPermissions: new Map(),
    events: new Set(),
    source: 'remote',
    ...overrides,
  }
}

function analyze(spec, method, minAppVersion = '99.0.0', permissions = []) {
  return analyzeApiUsage({
    manifest: buildManifest({
      schemaVersion: 1, id: 'test.live-spec', name: 'Live spec test',
      version: '1.0.0', entrypoint: 'main.js', minAppVersion, permissions,
    }),
    files: new Map([['main.js', `Otzaria.call(${JSON.stringify(method)}, {})`]]),
    spec,
  })
}

test('live metadata cannot raise an existing method minimum version', () => {
  const method = 'app.openUrl'
  const floor = buildFallbackSpec()
  const since = floor.methodMinVersions.get(method)
  assert.ok(since)
  const merged = mergeWithFallback(liveSpec({
    apiMethods: new Set([method]),
    methodMinVersions: new Map([[method, '99.0.0']]),
  }))
  assert.equal(merged.methodMinVersions.get(method), since)
  assert.deepEqual(analyze(merged, method, since).methodVersionErrors, [])
})

test('live metadata cannot relax an existing method minimum version', () => {
  const method = 'app.openUrl'
  const floor = buildFallbackSpec()
  const merged = mergeWithFallback(liveSpec({
    apiMethods: new Set([method]),
    methodMinVersions: new Map([[method, '0.0.0']]),
  }))
  const findings = analyze(merged, method, '0.0.0').methodVersionErrors
  assert.equal(findings.length, 1)
  assert.equal(findings[0].since, floor.methodMinVersions.get(method))
})

test('an existing method retains its reviewed required permission', () => {
  const method = 'app.openUrl'
  const permission = buildFallbackSpec().methodPermissions.get(method)
  const merged = mergeWithFallback(liveSpec({
    apiMethods: new Set([method]),
    methodPermissions: new Map([[method, 'network.access']]),
  }))
  assert.equal(merged.methodPermissions.get(method), permission)
  assert.deepEqual(analyze(merged, method, '99.0.0', [permission]).missingPermissions, [])
})

test('live metadata cannot add a manifest permission to a known scoped method', () => {
  const method = 'fs.readFile'
  assert.equal(buildFallbackSpec().methodPermissions.has(method), false)
  const merged = mergeWithFallback(liveSpec({
    apiMethods: new Set([method]),
    methodPermissions: new Map([[method, 'fs.folder_access']]),
  }))
  assert.equal(merged.methodPermissions.has(method), false)
  assert.deepEqual(analyze(merged, method).missingPermissions, [])
})

test('known undocumented methods retain the absence of both constraints', () => {
  const method = 'network.fetch'
  const floor = buildFallbackSpec()
  assert.equal(floor.methodMinVersions.has(method), false)
  assert.equal(floor.methodPermissions.has(method), false)
  const merged = mergeWithFallback(liveSpec({
    apiMethods: new Set([method]),
    methodMinVersions: new Map([[method, '99.0.0']]),
    methodPermissions: new Map([[method, 'network.access']]),
  }))
  const findings = analyze(merged, method, '0.0.0')
  assert.deepEqual(findings.unknownMethods, [])
  assert.deepEqual(findings.methodVersionErrors, [])
  assert.deepEqual(findings.missingPermissions, [])
})

test('a new API receives its live version and permission rules', () => {
  const method = 'future.example'
  const permission = 'future.use'
  const merged = mergeWithFallback(liveSpec({
    apiMethods: new Set([method]),
    permissions: new Set([permission]),
    events: new Set(['future.ready']),
    methodMinVersions: new Map([[method, '1.2.3']]),
    methodPermissions: new Map([[method, permission]]),
  }))
  assert.ok(merged.apiMethods.has(method))
  assert.ok(merged.apiMethods.has('app.openUrl'))
  assert.ok(merged.permissions.has(permission))
  assert.ok(merged.events.has('future.ready'))
  const incomplete = analyze(merged, method, '1.0.0')
  assert.deepEqual(incomplete.unknownMethods, [])
  assert.equal(incomplete.methodVersionErrors[0].since, '1.2.3')
  assert.equal(incomplete.missingPermissions[0].permission, permission)
  const valid = analyze(merged, method, '1.2.3', [permission])
  assert.deepEqual(valid.methodVersionErrors, [])
  assert.deepEqual(valid.missingPermissions, [])
})

test('orphan live mappings do not introduce rules outside the live API surface', () => {
  const method = 'future.orphan'
  const merged = mergeWithFallback(liveSpec({
    methodMinVersions: new Map([[method, '1.2.3']]),
    methodPermissions: new Map([[method, 'future.use']]),
  }))
  assert.equal(merged.apiMethods.has(method), false)
  assert.equal(merged.methodMinVersions.has(method), false)
  assert.equal(merged.methodPermissions.has(method), false)
})
