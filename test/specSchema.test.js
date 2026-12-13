'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { validateFullSpecJson } = require('../scripts/validate-spec')
const { parseSpecJson } = require('../src/apiSpec')
const spec = require('../src/spec.json')

const copySpec = () => JSON.parse(JSON.stringify(spec))

test('the complete bundled contract passes validation without changing its data', () => {
  const candidate = copySpec()
  const before = JSON.stringify(candidate)
  assert.equal(validateFullSpecJson(candidate), candidate)
  assert.equal(JSON.stringify(candidate), before)
  assert.deepEqual(validateFullSpecJson(before), candidate)
})

test('full sync validation requires sections that API-only projections may omit', () => {
  for (const key of ['baselinePermissions', 'legacyPermissionAliases', 'versions', 'manifest', 'designRules']) {
    const candidate = copySpec()
    delete candidate[key]
    assert.doesNotThrow(() => parseSpecJson(candidate), `public API projection: ${key}`)
    assert.throws(() => validateFullSpecJson(candidate), new RegExp(key))
  }
})

test('baseline permissions, aliases and manifest values must have their consumed types', () => {
  assert.throws(() => validateFullSpecJson({ ...spec, baselinePermissions: null }), /baselinePermissions/)
  assert.throws(() => validateFullSpecJson({ ...spec, baselinePermissions: [false] }), /baselinePermissions/)
  assert.throws(() => validateFullSpecJson({ ...spec, legacyPermissionAliases: [] }), /legacyPermissionAliases/)
  assert.throws(() => validateFullSpecJson({ ...spec, legacyPermissionAliases: { example: 1 } }), /legacyPermissionAliases/)
  for (const stability of [undefined, null, 'stable', [], ['stable', false]]) {
    assert.throws(() => validateFullSpecJson({ ...spec, manifest: { stability } }), /manifest.stability/)
  }
})

test('runtime version constants must be present strings', () => {
  for (const key of ['whenCondition', 'headless']) {
    const candidate = copySpec()
    delete candidate.versions[key]
    assert.throws(() => validateFullSpecJson(candidate), new RegExp(`versions.${key}`))
    candidate.versions[key] = 1
    assert.throws(() => validateFullSpecJson(candidate), new RegExp(`versions.${key}`))
  }
})

test('design rule collections are typed before replacing the bundled contract', () => {
  for (const key of ['colorKeywords', 'fontFamilyKeywords', 'skippedAtRules']) {
    for (const value of [undefined, null, 'font-face', [false]]) {
      const candidate = copySpec()
      candidate.designRules[key] = value
      assert.throws(() => validateFullSpecJson(candidate), new RegExp(`designRules.${key}`))
    }
  }
})

test('design hints and selector patterns cannot break module initialization', () => {
  for (const value of [undefined, 1, '', '(']) {
    const candidate = copySpec()
    candidate.designRules.topBarSelectorPattern = value
    assert.throws(() => validateFullSpecJson(candidate), /designRules.topBarSelectorPattern/)
  }
  for (const key of ['fontFamily', 'fontSizePx', 'radiusPx']) {
    const candidate = copySpec()
    delete candidate.designRules.hints[key]
    assert.throws(() => validateFullSpecJson(candidate), new RegExp(`designRules.hints.${key}`))
  }
})

const whenRules = () => ({
  kinds: ['setting', 'storage', 'all', 'any', 'not'],
  leafOperators: ['equals', 'notEquals', 'exists', 'contains', 'greaterThan'],
  maxDepth: 5, maxLeaves: 20, maxKeyLength: 128, maxContainsLength: 100,
})

test('new rule metadata is optional for older snapshots and checked when present', () => {
  const older = copySpec()
  delete older.whenConditions
  delete older.permissionMinVersions
  delete older.manifest.toolTabIconNamePattern
  assert.doesNotThrow(() => validateFullSpecJson(older))
  const candidate = copySpec()
  candidate.whenConditions = whenRules()
  candidate.permissionMinVersions = { 'fs.folder_access': '0.9.97' }
  candidate.manifest.toolTabIconNamePattern = '^(?:otzaria:|fluent:)?[a-z0-9_]+_24_(regular|filled)$'
  assert.equal(validateFullSpecJson(candidate), candidate)
})

test('when metadata rejects unknown grammar until its semantics are implemented', () => {
  for (const field of ['kinds', 'leafOperators']) {
    const known = whenRules()[field][0]
    for (const value of [undefined, null, [], 'storage', [false], ['unknown'], [known, known]]) {
      const candidate = { ...spec, whenConditions: { ...whenRules(), [field]: value } }
      assert.throws(() => validateFullSpecJson(candidate), new RegExp('whenConditions.' + field))
    }
  }
  for (const value of [undefined, null, []]) {
    assert.throws(() => validateFullSpecJson({ ...spec, whenConditions: value }), /whenConditions/)
  }
})

test('when metadata requires positive integer limits', () => {
  for (const field of ['maxDepth', 'maxLeaves', 'maxKeyLength', 'maxContainsLength']) {
    for (const value of [undefined, null, 0, -1, 1.5, '5']) {
      const candidate = { ...spec, whenConditions: { ...whenRules(), [field]: value } }
      assert.throws(() => validateFullSpecJson(candidate), new RegExp('whenConditions.' + field))
    }
  }
})

test('generated icon patterns and permission versions have usable types', () => {
  for (const value of [undefined, null, 1, '', '(']) {
    const candidate = copySpec()
    candidate.manifest.toolTabIconNamePattern = value
    assert.throws(() => validateFullSpecJson(candidate), /manifest.toolTabIconNamePattern/)
  }
  for (const permissionMinVersions of [undefined, null, [], { 'fs.folder_access': 99 }, { 'fs.folder_access': '' }]) {
    assert.throws(() => validateFullSpecJson({ ...spec, permissionMinVersions }), /permissionMinVersions/)
  }
})
