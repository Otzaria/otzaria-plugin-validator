'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { spawnSync } = require('node:child_process')
const path = require('node:path')
const {
  buildManifest, validateManifestFields, validateStartupWhenConditions,
} = require('../src/index')
const spec = require('../src/spec.json')

const checkWhen = (when) => validateStartupWhenConditions({
  minAppVersion: '0.9.99',
  contributes: { startup: { toolbarItems: [{ when }] } },
})

test('contains and greaterThan accept the same scalar types as PluginWhenCondition', () => {
  for (const kind of ['setting', 'storage']) {
    for (const contains of ['word', ' ', 'א'.repeat(100), 0, -2, 1.5]) {
      assert.deepEqual(checkWhen({ [kind]: { key: 'sample', contains } }), [])
    }
    for (const greaterThan of [0, -2, 1.5]) {
      assert.deepEqual(checkWhen({ [kind]: { key: 'sample', greaterThan } }), [])
    }
  }
})

test('contains rejects wrong types, empty strings and strings above the app limit', () => {
  for (const contains of [null, true, false, [], {}]) {
    assert.match(checkWhen({ storage: { key: 'sample', contains } }).join('\n'), /string or a number/)
  }
  for (const contains of ['', 'א'.repeat(101)]) {
    assert.match(checkWhen({ storage: { key: 'sample', contains } }).join('\n'), /up to 100 characters/)
  }
})

test('greaterThan rejects strings, booleans and structured values without coercion', () => {
  for (const greaterThan of ['1', '', null, true, false, [], {}]) {
    assert.match(checkWhen({ storage: { key: 'sample', greaterThan } }).join('\n'), /must be a number/)
  }
})

test('new leaf operators still require one operator and preserve settings policy', () => {
  assert.match(checkWhen({ storage: { key: 'sample', contains: 'a', greaterThan: 1 } }).join('\n'), /exactly one operator/)
  assert.match(checkWhen({ storage: { key: 'sample', contains: 'a', exists: true } }).join('\n'), /exactly one operator/)
  assert.match(checkWhen({ storage: { key: 'sample', contain: 'a' } }).join('\n'), /unsupported when field/)
  assert.match(checkWhen({ setting: { key: 'key-library-path', contains: 'a' } }).join('\n'), /שאינה זמינה/)
  assert.deepEqual(checkWhen({ storage: { key: 'key-library-path', contains: 'a' } }), [])
})

test('new operators work in nested conditions and all supported startup entries', () => {
  const when = { all: [
    { storage: { key: 'selection', contains: 'word' } },
    { not: { setting: { key: 'key-font-size', greaterThan: 30 } } },
  ] }
  assert.deepEqual(validateStartupWhenConditions({
    minAppVersion: '0.9.99',
    contributes: { startup: {
      toolbarItems: [{ when }],
      contextMenuItems: [{ when }],
      searchDialogItems: [{ when }],
      activationEvents: [{ topic: 'app.startup', when }],
    } },
  }), [])
})

const iconErrors = (iconName) => validateManifestFields({
  manifest: buildManifest({
    id: 'test.icon', name: 'icon', version: '1.0.0', entrypoint: 'index.html',
    contributes: { toolTab: { iconName } },
  }),
  validPermissions: new Set(),
  rules: ['toolTabIcon'],
})

test('tool-tab icons accept the app library prefixes and retain format checks', () => {
  for (const icon of ['book_24_regular', 'fluent:book_24_regular', 'otzaria:book_24_filled']) {
    assert.deepEqual(iconErrors(icon), [], icon)
  }
  for (const icon of ['other:book_24_regular', 'Fluent:book_24_regular', 'fluent:book_20_regular', 'fluent:Book_24_regular', 'book_24_unknown']) {
    assert.equal(iconErrors(icon).length, 1, icon)
  }
})

// Load a candidate snapshot in a separate process so module-level constants
// are exercised without mutating the other tests' module caches.
function withSpec(candidate, verify) {
  const source = [
    'const candidate = JSON.parse(require("node:fs").readFileSync(0, "utf8"));',
    'const sourcePath = require.resolve("./src/spec.json");',
    'require(sourcePath);',
    'require.cache[sourcePath].exports = candidate;',
    '(' + verify.toString() + ')(require("node:assert/strict"), require("./src/index"));',
  ].join('\n')
  const run = spawnSync(process.execPath, ['-e', source], {
    cwd: path.join(__dirname, '..'), input: JSON.stringify(candidate),
    encoding: 'utf8', timeout: 10000,
  })
  assert.equal(run.status, 0, String(run.error || '') + '\n' + run.stdout + '\n' + run.stderr)
}

test('snapshots without the new metadata keep current app-compatible defaults', () => {
  const candidate = structuredClone(spec)
  delete candidate.whenConditions
  delete candidate.manifest.toolTabIconNamePattern
  delete candidate.permissionMinVersions
  withSpec(candidate, (assert, validator) => {
    assert.deepEqual(validator.validateStartupWhenConditions({
      minAppVersion: '0.9.99',
      contributes: { startup: { toolbarItems: [{ when: { all: [
        { storage: { key: 'text', contains: 'word' } },
        { storage: { key: 'count', greaterThan: 1 } },
      ] } }] } },
    }), [])
    assert.equal(validator.TOOL_TAB_ICON_NAME_RE.test('otzaria:book_24_filled'), true)
    assert.equal(validator.PERMISSION_MIN_VERSION['fs.folder_access'], '0.9.97')
    assert.equal(validator.PERMISSION_MIN_VERSION['plugin.open_other'], '0.9.97')
  })
})

test('generated grammar, limits, icon pattern and permission versions drive validation', () => {
  const candidate = structuredClone(spec)
  candidate.whenConditions = {
    kinds: ['setting', 'storage', 'all', 'any'],
    leafOperators: ['contains', 'exists'],
    maxDepth: 2, maxLeaves: 2, maxKeyLength: 4, maxContainsLength: 3,
  }
  candidate.manifest.toolTabIconNamePattern = '^custom_24_regular$'
  candidate.permissionMinVersions = { 'fs.folder_access': '0.9.99' }
  withSpec(candidate, (assert, validator) => {
    const check = (when) => validator.validateStartupWhenConditions({
      minAppVersion: '0.9.99',
      contributes: { startup: { toolbarItems: [{ when }] } },
    })
    const leaf = { storage: { key: 'text', contains: 'abc' } }
    assert.deepEqual(check({ all: [leaf, leaf] }), [])
    assert.match(check({ all: [{ any: [leaf] }] }).join('\n'), /nested too deeply/)
    assert.ok(check({ all: [leaf, leaf, leaf] }).length > 0)
    assert.match(check({ storage: { key: 'longer', contains: 'abc' } }).join('\n'), /up to 4 characters/)
    assert.match(check({ storage: { key: 'text', contains: 'abcd' } }).join('\n'), /up to 3 characters/)
    assert.match(check({ not: leaf }).join('\n'), /unsupported when operator/)
    assert.match(check({ storage: { key: 'text', greaterThan: 1 } }).join('\n'), /unsupported when field/)
    assert.equal(validator.TOOL_TAB_ICON_NAME_RE.test('custom_24_regular'), true)
    assert.equal(validator.TOOL_TAB_ICON_NAME_RE.test('book_24_regular'), false)
    const manifest = validator.buildManifest({
      id: 'test.permission', name: 'permission', version: '1.0.0', entrypoint: 'index.js',
      minAppVersion: '0.9.98.1', permissions: ['fs.folder_access'],
    })
    const usage = validator.analyzeApiUsage({
      manifest, files: new Map(), spec: validator.mergeWithFallback(validator.buildFallbackSpec()),
    })
    assert.equal(usage.permissionVersionErrors.length, 1)
    assert.equal(usage.permissionVersionErrors[0].since, '0.9.99')
    assert.equal(validator.PERMISSION_MIN_VERSION['plugin.open_other'], '0.9.97')
  })
})
