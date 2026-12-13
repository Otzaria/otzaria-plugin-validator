'use strict'

const { parseSpecJson } = require('../src/apiSpec')
const { validateWhenConditionSpec } = require('../src/whenValidator')

// parseSpecJson deliberately accepts the public API-surface projection used by
// existing consumers. Replacing the bundled contract needs the additional
// sections consumed by knownApi/extendedValidator at module initialization.
// Validate them before writing, so a truncated generator output cannot leave
// both the validator and its synchronization script unable to load.
function validateFullSpecJson(raw) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw
  parseSpecJson(data)

  const object = (value, field) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`missing object field "${field}"`)
    }
    return value
  }
  const string = (value, field) => {
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`missing non-empty string field "${field}"`)
    }
    return value
  }
  const strings = (value, field) => {
    if (!Array.isArray(value)) throw new Error(`missing array field "${field}"`)
    for (const item of value) string(item, field)
    return value
  }
  const stringMap = (value, field) => {
    for (const [key, item] of Object.entries(object(value, field))) {
      string(item, `${field}.${key}`)
    }
    return value
  }

  strings(data.baselinePermissions, 'baselinePermissions')
  stringMap(data.legacyPermissionAliases, 'legacyPermissionAliases')
  const manifest = object(data.manifest, 'manifest')
  if (strings(manifest.stability, 'manifest.stability').length === 0) {
    throw new Error('manifest.stability must not be empty')
  }
  // Optional for older snapshots; when emitted, these fields must be usable
  // by the installed grammar before the snapshot is replaced.
  if (Object.prototype.hasOwnProperty.call(manifest, 'toolTabIconNamePattern')) {
    const iconPattern = string(manifest.toolTabIconNamePattern, 'manifest.toolTabIconNamePattern')
    try {
      new RegExp(iconPattern)
    } catch (_err) {
      throw new Error('manifest.toolTabIconNamePattern must be a valid regular expression')
    }
  }
  if (Object.prototype.hasOwnProperty.call(data, 'whenConditions')) {
    validateWhenConditionSpec(data.whenConditions)
  }
  if (Object.prototype.hasOwnProperty.call(data, 'permissionMinVersions')) {
    stringMap(data.permissionMinVersions, 'permissionMinVersions')
  }
  const versions = stringMap(data.versions, 'versions')
  for (const key of ['whenCondition', 'headless']) string(versions[key], `versions.${key}`)

  const design = object(data.designRules, 'designRules')
  for (const key of ['colorKeywords', 'fontFamilyKeywords', 'skippedAtRules']) {
    strings(design[key], `designRules.${key}`)
  }
  const pattern = string(design.topBarSelectorPattern, 'designRules.topBarSelectorPattern')
  try {
    new RegExp(pattern, 'i')
  } catch (_err) {
    throw new Error('designRules.topBarSelectorPattern must be a valid regular expression')
  }
  const hints = object(design.hints, 'designRules.hints')
  for (const key of ['fontFamily', 'fontSizePx', 'radiusPx']) {
    string(hints[key], `designRules.hints.${key}`)
  }

  return data
}

module.exports = { validateFullSpecJson }
