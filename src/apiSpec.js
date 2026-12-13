'use strict'

// The SDK surface the validator checks plugins against.
//
// Source of truth: docs/plugin-sdk/spec.json in Otzaria/otzaria, generated from
// the app's own constants by tool/plugins/generate_plugin_spec.dart. A copy is
// VENDORED here at src/spec.json, so the reviewed SDK surface is available
// without network access.
//
// A live fetch of the same file is still attempted, so an API added after this
// release is accepted. Live additions can change findings for newer APIs;
// constraints for methods already known to this release remain vendored.

const {
  FALLBACK_PERMISSIONS,
  FALLBACK_API_METHODS,
  FALLBACK_METHOD_MIN_VERSION,
  FALLBACK_EVENTS,
  KNOWN_UNDOCUMENTED_METHODS,
  METHOD_REQUIRED_PERMISSION,
} = require('./knownApi')

// Absence of a constraint is also part of the reviewed contract. Include the
// validator's compatibility methods, not only the documented SDK methods.
const BUNDLED_METHODS = new Set([
  ...FALLBACK_API_METHODS,
  ...KNOWN_UNDOCUMENTED_METHODS,
  ...Object.keys(FALLBACK_METHOD_MIN_VERSION),
  ...Object.keys(METHOD_REQUIRED_PERMISSION),
])

const DEFAULT_SPEC_URL =
  'https://raw.githubusercontent.com/Otzaria/otzaria/dev/docs/plugin-sdk/spec.json'
const SUPPORTED_SPEC_SCHEMA = 1
const FETCH_TIMEOUT_MS = 15000

function buildFallbackSpec() {
  return {
    permissions: new Set(FALLBACK_PERMISSIONS),
    apiMethods: new Set(FALLBACK_API_METHODS),
    methodMinVersions: new Map(Object.entries(FALLBACK_METHOD_MIN_VERSION)),
    methodPermissions: new Map(Object.entries(METHOD_REQUIRED_PERMISSION)),
    events: new Set(FALLBACK_EVENTS),
    source: 'vendored',
  }
}

// Turn a parsed spec.json into the Sets/Maps the validators consume. Throws on
// a shape it does not recognise, so a truncated or wrong file falls back to the
// vendored copy instead of silently shrinking the known surface.
function parseSpecJson(raw) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (!data || typeof data !== 'object') throw new Error('spec is not an object')
  if (data.schemaVersion !== SUPPORTED_SPEC_SCHEMA) {
    throw new Error(`unsupported schemaVersion ${data.schemaVersion}`)
  }
  const list = (value, field) => {
    if (!Array.isArray(value)) throw new Error(`missing array field "${field}"`)
    if (value.some((item) => typeof item !== 'string')) {
      throw new Error(`non-string entry in "${field}"`)
    }
    return value
  }
  const map = (value, field) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`missing object field "${field}"`)
    }
    return value
  }

  const permissions = list(data.permissions, 'permissions')
  const apiMethods = list(data.apiMethods, 'apiMethods')
  if (permissions.length < 5 || apiMethods.length < 10) {
    throw new Error('spec looked malformed (too few permissions/methods)')
  }

  const stringMap = (value, field) => {
    const result = map(value, field)
    if (Object.values(result).some((item) => typeof item !== 'string')) {
      throw new Error(`non-string value in "${field}"`)
    }
    return result
  }
  const settings = map(data.settings, 'settings')
  if (settings.policy !== 'blocklist') throw new Error('unsupported settings policy')
  for (const key of ['blockedSubstrings', 'blockedPrefixes', 'blockedKeys']) {
    list(settings[key], `settings.${key}`)
  }
  return {
    permissions: new Set(permissions),
    apiMethods: new Set([
      ...apiMethods,
      ...list(data.undocumentedApiMethods, 'undocumentedApiMethods'),
    ]),
    methodMinVersions: new Map(
      Object.entries(stringMap(data.methodMinVersions, 'methodMinVersions'))
    ),
    methodPermissions: new Map(
      Object.entries(stringMap(data.methodPermissions, 'methodPermissions'))
    ),
    events: new Set(list(data.events, 'events')),
    source: 'remote',
  }
}

// Fetch the live spec.json. Any failure returns the reviewed vendored copy;
// APIs added since that snapshot are then unrecognized until a package update.
async function getApiSpec(url = DEFAULT_SPEC_URL) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      cache: 'no-store',
      signal: controller.signal,
      headers: { 'User-Agent': 'otzaria-plugin-validator-action' },
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return parseSpecJson(await response.text())
  } catch (err) {
    const spec = buildFallbackSpec()
    spec.error = err && err.message ? err.message : String(err)
    return spec
  } finally {
    clearTimeout(timer)
  }
}

// Union live API names over the vendored floor. Existing method constraints
// (including absence of a constraint) change only with a reviewed package.
// Live version and permission rules apply only to newly introduced methods.
function mergeWithFallback(spec) {
  const apiMethods = new Set([...FALLBACK_API_METHODS, ...spec.apiMethods])
  const methodMinVersions = new Map(Object.entries(FALLBACK_METHOD_MIN_VERSION))
  if (spec.methodMinVersions) {
    for (const [method, version] of spec.methodMinVersions) {
      if (apiMethods.has(method) && !BUNDLED_METHODS.has(method)) {
        methodMinVersions.set(method, version)
      }
    }
  }
  const methodPermissions = new Map(Object.entries(METHOD_REQUIRED_PERMISSION))
  if (spec.methodPermissions) {
    for (const [method, permission] of spec.methodPermissions) {
      if (apiMethods.has(method) && !BUNDLED_METHODS.has(method)) {
        methodPermissions.set(method, permission)
      }
    }
  }
  return {
    permissions: new Set([...FALLBACK_PERMISSIONS, ...spec.permissions]),
    apiMethods,
    methodMinVersions,
    methodPermissions,
    events: new Set([...FALLBACK_EVENTS, ...spec.events]),
    source: spec.source,
    error: spec.error,
  }
}

module.exports = {
  DEFAULT_SPEC_URL,
  SUPPORTED_SPEC_SCHEMA,
  getApiSpec,
  mergeWithFallback,
  buildFallbackSpec,
  parseSpecJson,
}
