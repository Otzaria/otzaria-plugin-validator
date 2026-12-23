'use strict'

// The Otzaria plugin SDK surface, read from the machine-readable spec that the
// app generates from its own constants (tool/plugins/generate_plugin_spec.dart
// in Otzaria/otzaria → docs/plugin-sdk/spec.json).
//
// The spec is VENDORED at src/spec.json for offline validation. A live fetch
// can recognize newer APIs, while this snapshot owns existing method rules.
// `npm run sync:spec` refreshes it; the drift check compares its pinned source
// unless --live is requested.
//
// Everything below that is NOT in the spec is a validator-local rule and is
// marked as such.

const SPEC = require('./spec.json')

const SUPPORTED_SPEC_SCHEMA = 1
if (SPEC.schemaVersion !== SUPPORTED_SPEC_SCHEMA) {
  throw new Error(
    `src/spec.json schemaVersion ${SPEC.schemaVersion} is not supported ` +
      `(expected ${SUPPORTED_SPEC_SCHEMA}). Update the validator.`
  )
}

const FALLBACK_PERMISSIONS = [...SPEC.permissions]

// Baseline permissions: granted to every plugin automatically. Using their APIs
// without declaring them is not a warning; declaring them only earns a nudge.
const BASELINE_PERMISSIONS = new Set(SPEC.baselinePermissions)

// New permission (key) covered by a legacy declaration (value).
const LEGACY_PERMISSION_ALIASES = { ...SPEC.legacyPermissionAliases }

// Minimum Otzaria version in which a declared permission exists. The generated
// map contains thresholds explicitly enforced by the app. Keep the existing
// compatibility defaults for older snapshots and permissions not catalogued
// there; a method's introduction date does not prove its permission's date.
const PERMISSION_MIN_VERSION = {
  'fs.folder_access': '0.9.97',
  'plugin.open_other': '0.9.97',
  ...SPEC.permissionMinVersions,
}

// Which Otzaria settings a plugin may read (settings.get, and a `when` leaf of
// kind `setting`). Since 0.9.97 the policy is a BLOCKLIST: everything is
// readable except what the app blocks. Mirrors
// PluginSettingsAccessPolicy.isBlocked — same order, same normalisation.
const SETTINGS_POLICY = SPEC.settings
if (SETTINGS_POLICY.policy !== 'blocklist') {
  throw new Error(`unsupported settings policy "${SETTINGS_POLICY.policy}"`)
}
const BLOCKED_SETTING_KEYS = new Set(SETTINGS_POLICY.blockedKeys)
const BLOCKED_SETTING_PREFIXES = SETTINGS_POLICY.blockedPrefixes
const BLOCKED_SETTING_SUBSTRINGS = SETTINGS_POLICY.blockedSubstrings

function isBlockedSettingKey(key) {
  const normalized = String(key == null ? '' : key).trim().toLowerCase()
  if (normalized === '') return true
  if (BLOCKED_SETTING_KEYS.has(normalized)) return true
  if (BLOCKED_SETTING_PREFIXES.some((p) => normalized.startsWith(p))) return true
  return BLOCKED_SETTING_SUBSTRINGS.some((part) => normalized.includes(part))
}

// contributes.startup `when` conditions exist from this version on.
const WHEN_CONDITION_MIN_VERSION = SPEC.versions.whenCondition

// Headless plugins (manifest `headless: true`) exist from this version on.
const HEADLESS_MIN_VERSION = SPEC.versions.headless

// contributes.toolTab.allowMultipleInstances exists from this version on.
// Mirrors PluginExtendedValidator._multipleInstancesMinVersion; the generated
// spec does not export it.
const MULTIPLE_INSTANCES_MIN_VERSION = '0.9.99'

const FALLBACK_API_METHODS = [...SPEC.apiMethods]

// Minimum Otzaria version each API was added in. A plugin that calls an API
// newer than its declared minAppVersion is a blocking error.
const FALLBACK_METHOD_MIN_VERSION = { ...SPEC.methodMinVersions }

const FALLBACK_EVENTS = [...SPEC.events]

// APIs that exist in real plugins but are not documented publicly. The first
// two come from the app's own list; the rest are VALIDATOR-LOCAL, kept so
// plugins in the wild are not warned about them.
const KNOWN_UNDOCUMENTED_METHODS = [
  ...new Set([...SPEC.undocumentedApiMethods, 'network.fetch', 'plugin.uninstall']),
]

// method -> required permission. Used both for "missing permission" warnings
// and as a hint when an invalid permission is declared in the manifest.
const METHOD_REQUIRED_PERMISSION = { ...SPEC.methodPermissions }

// Allowed values of manifest `stability`.
const VALID_STABILITY_VALUES = [...SPEC.manifest.stability]

// Fields on the Otzaria holder object that are not API methods (shorthand scanner).
const RESERVED_HOLDER_FIELDS = new Set([
  'call', 'on', 'off', 'emit', 'once', 'use', 'init', 'setup', 'ready',
])

// Directories never packed into a .otzplugin; an entrypoint inside one breaks silently.
const SKIP_DIRS = new Set([
  '.git', '.svn', '.hg', '.idea', '.vscode',
  'node_modules', '__pycache__', '.claude',
])

// Repo-metadata directories that are never part of a plugin (CI config, store
// screenshots). Skipped when packaging, on top of SKIP_DIRS.
const METADATA_DIRS = new Set(['.github', 'screenshots'])

// True for directories that are never plugin assets: the explicit metadata set
// plus any hidden directory (tool artifacts like .gstack, .github, .vscode...).
function isMetadataDir(name) {
  if (name === '.' || name === '..') return false
  return METADATA_DIRS.has(name) || name.startsWith('.')
}

// True for repo-metadata files that are never plugin assets (docs, licenses,
// dotfiles, lockfiles). Skipped when packaging so the .otzplugin stays lean.
function isMetadataFile(relName) {
  const base = relName.split('/').pop()
  if (base.startsWith('.')) return true // .gitignore, .editorconfig, .DS_Store, .eslintrc...
  const lower = base.toLowerCase()
  if (/\.md$/.test(lower)) return true
  if (lower.startsWith('license') || lower.startsWith('licence')) return true
  if (lower === 'package-lock.json' || lower === 'yarn.lock' || lower === 'pnpm-lock.yaml') return true
  return false
}

// Generated from PluginManifest.toolTabIconNamePattern. The fallback is the
// same current app pattern for snapshots that predate this exported field.
const TOOL_TAB_ICON_NAME_RE = new RegExp(
  SPEC.manifest.toolTabIconNamePattern === undefined
    ? '^(?:otzaria:|fluent:)?[a-z0-9_]+_24_(regular|filled)$'
    : SPEC.manifest.toolTabIconNamePattern
)

// Hosts Otzaria treats as local (network.localhost) rather than internet
// (network.access): `localhost`, `::1` and 127.0.0.0 - 127.0.0.255 in canonical
// decimal form. Anything else (127.0.1.1, 127.1, 127.0.0.01, `localhost.`,
// 192.168.x.x, ...) is internet. Mirrors isLoopbackHost in
// lib/plugins/models/plugin_network_allowlist.dart.
const LOOPBACK_HOST_NAMES = new Set(['localhost', '::1'])
const IPV4_LOOPBACK_RE = /^127\.0\.0\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/

function isLoopbackHost(host) {
  const normalized = String(host).toLowerCase()
  return LOOPBACK_HOST_NAMES.has(normalized) || IPV4_LOOPBACK_RE.test(normalized)
}

/** @deprecated names only; the 127.0.0.x range is not in this set. Use isLoopbackHost. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])

// From this Otzaria version network.access (internet) and network.localhost
// (local services) are strictly separate. A plugin whose minAppVersion is at
// least this must declare the permission that matches each allowlist entry.
// Mirrors pluginStrictNetworkPermissionsVersion in
// lib/plugins/models/plugin_network_permission_mode.dart.
// Transitional fallback for spec snapshots generated before this field existed.
const STRICT_NETWORK_PERMISSIONS_VERSION = SPEC.versions.strictNetworkPermissions || '0.9.98.1'

module.exports = {
  FALLBACK_PERMISSIONS,
  BASELINE_PERMISSIONS,
  LEGACY_PERMISSION_ALIASES,
  PERMISSION_MIN_VERSION,
  BLOCKED_SETTING_KEYS,
  BLOCKED_SETTING_PREFIXES,
  BLOCKED_SETTING_SUBSTRINGS,
  isBlockedSettingKey,
  WHEN_CONDITION_MIN_VERSION,
  HEADLESS_MIN_VERSION,
  MULTIPLE_INSTANCES_MIN_VERSION,
  FALLBACK_API_METHODS,
  FALLBACK_METHOD_MIN_VERSION,
  FALLBACK_EVENTS,
  KNOWN_UNDOCUMENTED_METHODS,
  METHOD_REQUIRED_PERMISSION,
  RESERVED_HOLDER_FIELDS,
  SKIP_DIRS,
  METADATA_DIRS,
  isMetadataDir,
  isMetadataFile,
  TOOL_TAB_ICON_NAME_RE,
  LOOPBACK_HOSTS,
  isLoopbackHost,
  STRICT_NETWORK_PERMISSIONS_VERSION,
  VALID_STABILITY_VALUES,
  SPEC,
}
