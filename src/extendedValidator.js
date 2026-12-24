'use strict'

const { isIP } = require('node:net')

const {
  KNOWN_UNDOCUMENTED_METHODS,
  isLoopbackHost,
  STRICT_NETWORK_PERMISSIONS_VERSION,
  METHOD_REQUIRED_PERMISSION,
  RESERVED_HOLDER_FIELDS,
  BASELINE_PERMISSIONS,
  LEGACY_PERMISSION_ALIASES,
  PERMISSION_MIN_VERSION,
  MULTIPLE_INSTANCES_MIN_VERSION,
  SPEC,
} = require('./knownApi')
const { compareCoreVersions } = require('./manifestValidator')
const { validateWhenConditions } = require('./whenValidator')
const { validateHeadless } = require('./headlessValidator')
const { analyzePlatforms } = require('./platforms')

const CODE_FILE_RE = /\.(?:js|mjs|cjs|html?|vue|svelte)$/i
const STYLE_FILE_RE = /\.(?:css|html?)$/i

const isCodeLikeFile = (name) => CODE_FILE_RE.test(name)
const isStyleLikeFile = (name) => STYLE_FILE_RE.test(name)

// ---- Code scanning ----------------------------------------------------------

const CALL_RE = /Otzaria\s*\.\s*call\s*\(\s*['"]([a-zA-Z][\w.]*)['"]/g
const ON_RE = /Otzaria\s*\.\s*on\s*\(\s*['"]([a-zA-Z][\w.]*)['"]/g
const OFF_RE = /Otzaria\s*\.\s*off\s*\(\s*['"]([a-zA-Z][\w.]*)['"]/g
const SHORTHAND_RE = /Otzaria\s*\.\s*([a-z][a-zA-Z0-9_]*)\s*\.\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\(/g

// Strip comments before scanning so that example calls inside JSDoc/SDK shims
// are not counted. String and regex literals are placeholdered first so that
// '//' inside a URL or regex does not chop a real call after it.
// Port of PluginExtendedValidator._stripCommentsForScan.
function stripCommentsForScan(text) {
  let stripped = text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')

  const placeholders = []
  const stash = (m) => {
    const idx = placeholders.length
    placeholders.push(m)
    return ` STR${idx} `
  }

  stripped = stripped.replace(
    /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g,
    (m) => stash(m)
  )

  stripped = stripped.replace(
    // Keep '[' exclusive to the character-class branch. Disjoint alternatives
    // avoid ambiguous backtracking while retaining ordinary regex literals.
    /(^|[=(,;:!?~&|+\-*/%<>{}[\]]|=>|\breturn\b|\bthrow\b|\bin\b|\bof\b|\btypeof\b|\bdelete\b|\bvoid\b|\binstanceof\b|\bnew\b)(\s*)(\/(?:\\.|\[(?:\\.|[^\]\\\n\r])*\]|[^/\\[\n\r])+?\/[gimsuyd]*)/g,
    (_m, ctx, ws, re) => {
      const idx = placeholders.length
      placeholders.push(re)
      return `${ctx}${ws} STR${idx} `
    }
  )

  stripped = stripped.replace(/\/\/[^\n\r]*/g, '')
  stripped = stripped.replace(/ STR(\d+) /g, (_m, n) => placeholders[Number(n)])
  return stripped
}

function scanCodeForApiUsage(text) {
  const cleaned = stripCommentsForScan(text)
  const methods = new Set()
  const events = new Set()
  let m
  CALL_RE.lastIndex = 0
  while ((m = CALL_RE.exec(cleaned)) !== null) methods.add(m[1])
  SHORTHAND_RE.lastIndex = 0
  while ((m = SHORTHAND_RE.exec(cleaned)) !== null) {
    if (RESERVED_HOLDER_FIELDS.has(m[1])) continue
    methods.add(`${m[1]}.${m[2]}`)
  }
  ON_RE.lastIndex = 0
  while ((m = ON_RE.exec(cleaned)) !== null) events.add(m[1])
  OFF_RE.lastIndex = 0
  while ((m = OFF_RE.exec(cleaned)) !== null) events.add(m[1])
  return { methods, events }
}

// ---- Design compliance (DESIGN_GUIDE.md) ------------------------------------

// Generated from plugin_design_rules.dart in the app. Keep policy and wording
// in that source; updating the bundled spec updates both validators together.
const DESIGN_RULES = SPEC.designRules
const ALLOWED_COLOR_KEYWORDS = new Set(DESIGN_RULES.colorKeywords)
const ALLOWED_FONT_FAMILY_KEYWORDS = new Set(DESIGN_RULES.fontFamilyKeywords)
const TOP_BAR_SELECTOR_RE = new RegExp(DESIGN_RULES.topBarSelectorPattern, 'i')
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const SKIPPED_AT_RULE_RE = DESIGN_RULES.skippedAtRules.length === 0 ? null : new RegExp(
  `@(?:${DESIGN_RULES.skippedAtRules.map(escapeRegex).join('|')})\\s*\\{[^}]*\\}`, 'gi'
)
const NAMED_COLOR_RE = /\b(black|white|red|green|blue|yellow|gray|grey|purple|orange|pink|brown|cyan|magenta|silver|gold|maroon|navy|teal|olive|aqua|fuchsia|lime|violet|indigo|coral|crimson|salmon|khaki|beige|ivory|wheat|tan|chocolate|tomato|turquoise|orchid)\b/i
const HEX_COLOR_RE = /#[0-9a-fA-F]{3,8}\b/g
const RGB_HSL_RE = /\b(?:rgb|rgba|hsl|hsla)\s*\(/g
const COLOR_PROP_RE = /(?:^|[\s;{])(color|background(?:-color)?|border(?:-(?:top|right|bottom|left))?(?:-color)?|outline(?:-color)?|fill|stroke)\s*:\s*([^;}]+)/gi

const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '')
const stripSkippedAtRules = (css) => SKIPPED_AT_RULE_RE ? css.replace(SKIPPED_AT_RULE_RE, '') : css

// הסלקטור של הכלל שבתוכו נמצא ההיסט — לחריגים תלויי-סלקטור בסריקת ה-CSS.
// (סריקה טקסטואלית: נסוגים אל ה-'{' הפותח, והסלקטור הוא מה שלפניו עד סוף
//  הכלל/הבלוק הקודם.)
function selectorAtOffset(css, index) {
  const open = css.lastIndexOf('{', index)
  if (open <= 0) return ''
  const start = Math.max(css.lastIndexOf('}', open - 1), css.lastIndexOf('{', open - 1))
  return css.slice(start + 1, open).trim()
}

// פס כותרת התוסף — הסלקטור המוסכם ב-DESIGN_GUIDE (`.topbar` / `.top-bar`).
function isTopBarSelector(selector) {
  return TOP_BAR_SELECTOR_RE.test(selector)
}

// קבצים מגיעים כטקסט מהתיקייה וכ-Buffer מהארכיון — שני הצרכנים, אותה סריקה.
const asText = (value) => (typeof value === 'string' ? value : value.toString('utf8'))

function checkDesignCompliance(files) {
  const violations = []
  const cssChunks = []
  let sawAnyHtml = false
  let sawAnyCss = false

  for (const [name, raw] of files) {
    if (/\.css$/i.test(name)) {
      sawAnyCss = true
      cssChunks.push({ name, css: asText(raw) })
    } else if (/\.html?$/i.test(name)) {
      sawAnyHtml = true
      const text = asText(raw)
      const rootMatch = text.match(/<html\b([^>]*)>/i)
      if (rootMatch) {
        const attrs = rootMatch[1]
        if (!/\bdir\s*=\s*['"]\s*rtl\s*['"]/i.test(attrs)) {
          violations.push(`${name}: תג <html> חייב לכלול dir="rtl"`)
        }
        if (!/\blang\s*=\s*['"]\s*he\s*['"]/i.test(attrs)) {
          violations.push(`${name}: תג <html> חייב לכלול lang="he"`)
        }
      }
      const styleRe = /<style[^>]*>([\s\S]*?)<\/style>/gi
      let sm
      while ((sm = styleRe.exec(text)) !== null) {
        cssChunks.push({ name: `${name} (<style>)`, css: sm[1] })
      }
    }
  }

  if (!sawAnyHtml && !sawAnyCss) {
    return { compliant: false, violations: ['לא נמצאו קבצי HTML/CSS שניתן לבדוק את תאימות העיצוב שלהם'] }
  }

  for (const { name, css } of cssChunks) {
    const stripped = stripSkippedAtRules(stripCssComments(css)).replace(/--[a-zA-Z_][\w-]*\s*:\s*[^;}]+;?/g, '')
    const seen = new Set()
    const addOnce = (type, message) => {
      if (seen.has(type)) return
      seen.add(type)
      violations.push(message)
    }

    const hexMatches = stripped.match(HEX_COLOR_RE) || []
    if (hexMatches.length > 0) {
      const sample = [...new Set(hexMatches)].slice(0, 3).join(', ')
      addOnce('hex', `${name}: צבעי hex מקודדים (${sample}). חובה var(--color-*)`)
    }

    RGB_HSL_RE.lastIndex = 0
    if (RGB_HSL_RE.test(stripped)) {
      addOnce('rgb', `${name}: ערכי rgb()/rgba()/hsl()/hsla() מקודדים. חובה var(--color-*)`)
    }

    COLOR_PROP_RE.lastIndex = 0
    let propMatch
    while ((propMatch = COLOR_PROP_RE.exec(stripped)) !== null) {
      const value = propMatch[2].trim()
      if (/var\s*\(/.test(value)) continue
      const firstToken = value.split(/[\s,]/)[0].toLowerCase()
      if (ALLOWED_COLOR_KEYWORDS.has(firstToken)) continue
      if (/^[\d.]+(px|em|rem|%)?$/.test(firstToken)) continue
      if (NAMED_COLOR_RE.test(value)) {
        addOnce('named', `${name}: שם צבע באנגלית בערך CSS ("${value.slice(0, 40)}"). חובה var(--color-*)`)
        break
      }
    }

    const fontFamRe = /font-family\s*:\s*([^;}]+)/gi
    let fmMatch
    while ((fmMatch = fontFamRe.exec(stripped)) !== null) {
      const value = fmMatch[1].trim()
      if (/var\s*\(\s*--font/i.test(value)) continue
      if (ALLOWED_FONT_FAMILY_KEYWORDS.has(value.toLowerCase())) continue
      addOnce('font-family', `${name}: font-family מקודד ("${value.slice(0, 50)}"). ${DESIGN_RULES.hints.fontFamily}`)
      break
    }

    const fontSizeRe = /font-size\s*:\s*([^;}]+)/gi
    let fsMatch
    while ((fsMatch = fontSizeRe.exec(stripped)) !== null) {
      const value = fsMatch[1].trim()
      if (/var\s*\(/.test(value)) continue
      if (/^\d+(?:\.\d+)?\s*(?:em|rem|%)$/i.test(value)) continue
      if (/^0(?:px)?$/.test(value)) continue
      // חריג פס הכותרת: DESIGN_GUIDE מחייב שם גדלים קשיחים ב-px דווקא, כדי
      // שהפס לא יתנפח עם גופן הקריאה של המשתמש. נאכף לפי שם הסלקטור.
      if (isTopBarSelector(selectorAtOffset(stripped, fsMatch.index))) continue
      if (/\d+\s*px/i.test(value)) {
        addOnce('font-size-px', `${name}: font-size ב-px קבוע ("${value.slice(0, 30)}"). ${DESIGN_RULES.hints.fontSizePx}`)
        break
      }
    }

    const radiusRe = /border-radius\s*:\s*([^;}]+)/gi
    let brMatch
    while ((brMatch = radiusRe.exec(stripped)) !== null) {
      const value = brMatch[1].trim()
      if (/var\s*\(/.test(value)) continue
      if (/^0(?:px)?(?:\s+0(?:px)?)*$/.test(value)) continue
      if (/^\d+(?:\.\d+)?\s*%$/.test(value)) continue
      if (/\d+\s*px/i.test(value)) {
        addOnce('radius-px', `${name}: border-radius ב-px קבוע ("${value.slice(0, 30)}"). ${DESIGN_RULES.hints.radiusPx}`)
        break
      }
    }
  }

  const usesColorVar = cssChunks.some(({ css }) => /var\s*\(\s*--color-/i.test(css))
  if (cssChunks.length > 0 && !usesColorVar) {
    violations.push('לא נמצא שימוש כלשהו ב-var(--color-*) — חובה להזין צבעים מ-API לפי תיעוד העיצוב')
  }

  return { compliant: violations.length === 0, violations }
}

// ---- contributes.toolTab ----------------------------------------------------

/**
 * Blocking validation of `contributes.toolTab.allowMultipleInstances`.
 * Port of PluginExtendedValidator._validateToolTabFlags.
 *
 * @param {object} args
 * @param {object} args.manifest normalized manifest (raw JSON under .raw)
 * @returns {string[]} blocking errors
 */
function validateToolTabFlags({ manifest }) {
  const raw = manifest.raw?.contributes?.toolTab?.allowMultipleInstances
  if (raw === undefined || raw === null || raw === false) return []
  if (raw !== true) return ['contributes.toolTab.allowMultipleInstances חייב להיות true או false']
  try {
    if (compareCoreVersions(MULTIPLE_INSTANCES_MIN_VERSION, manifest.minAppVersion) > 0) {
      return [
        'contributes.toolTab.allowMultipleInstances נתמך החל מגרסה ' +
          `${MULTIPLE_INSTANCES_MIN_VERSION}, אך minAppVersion שהוצהר הוא ` +
          `${manifest.minAppVersion}. עדכן את minAppVersion`,
      ]
    }
  } catch (_e) {
    // The CLI may skip installed-app compatibility validation, so no other
    // rule is guaranteed to report a malformed minimum version here.
    return ['contributes.toolTab.allowMultipleInstances דורש minAppVersion בפורמט גרסה תקין']
  }
  return []
}

// ---- API / permission cross-checks (shared, severity-free) ------------------

/**
 * Scan the plugin's code and cross-check it against the spec and the declared
 * permissions. Returns the findings BUCKETED BY KIND, with no severity of its
 * own: the Action treats most of them as warnings, the store treats the
 * baseline-permission bucket as a non-blocking advisory. Keeping the severity
 * out here is what lets both consumers share one implementation.
 *
 * @param {object} args
 * @param {object} args.manifest normalized manifest
 * @param {Map<string,string|Buffer>} args.files relative name -> contents
 * @param {{permissions:Set,apiMethods:Set,methodMinVersions:Map,methodPermissions:Map,events:Set}} args.spec
 * @returns {object} buckets of `{message, ...}` findings
 */
function analyzeApiUsage({ manifest, files, spec }) {
  const declared = new Set(manifest.permissions)
  const undocumented = new Set(KNOWN_UNDOCUMENTED_METHODS)
  const minAppVersion = manifest.minAppVersion

  const apiUsage = new Map()
  const eventUsage = new Map()
  for (const [name, raw] of files) {
    if (!isCodeLikeFile(name)) continue
    let text
    try {
      text = asText(raw)
    } catch (_e) {
      continue
    }
    const { methods, events } = scanCodeForApiUsage(text)
    for (const method of methods) {
      if (!apiUsage.has(method)) apiUsage.set(method, new Set())
      apiUsage.get(method).add(name)
    }
    for (const ev of events) {
      if (!eventUsage.has(ev)) eventUsage.set(ev, new Set())
      eventUsage.get(ev).add(name)
    }
  }

  const unknownMethods = []
  for (const [method, sources] of apiUsage) {
    if (spec.apiMethods.has(method) || undocumented.has(method)) continue
    unknownMethods.push({
      method,
      sources: [...sources],
      message: `קריאה ל-API לא מוכר: ${method} (קבצים: ${[...sources].join(', ')})`,
    })
  }

  const unknownEvents = []
  for (const [event, sources] of eventUsage) {
    if (spec.events.has(event)) continue
    unknownEvents.push({
      event,
      sources: [...sources],
      message: `רישום ל-event לא מוכר: ${event} (קבצים: ${[...sources].join(', ')})`,
    })
  }

  const missingPermissions = []
  for (const method of apiUsage.keys()) {
    // המיפוי נגזר מהמפרט; המפה המובנית היא רצפה למקרה שהאחזור נכשל.
    const permission =
      (spec.methodPermissions && spec.methodPermissions.get(method)) ||
      METHOD_REQUIRED_PERMISSION[method]
    if (!permission) continue
    // הרשאות בסיס ניתנות אוטומטית (אוצריא 0.9.97+) — אין צורך בהצהרה
    if (BASELINE_PERMISSIONS.has(permission)) continue
    if (declared.has(permission)) continue
    // הצהרה ותיקה מכסה הרשאה שפוצלה ממנה (ui.feedback → fs.folder_access)
    if (LEGACY_PERMISSION_ALIASES[permission] && declared.has(LEGACY_PERMISSION_ALIASES[permission])) continue
    // קריאות רשת מסתפקות גם ב-network.localhost (שירות מקומי), לא רק ב-network.access
    if (permission === 'network.access' && declared.has('network.localhost')) continue
    missingPermissions.push({
      method,
      permission,
      message: `התוסף משתמש ב-${method} אך לא ביקש את ההרשאה "${permission}" ב-manifest`,
    })
  }

  // הרשאת בסיס שהוצהרה — מיותרת; מומלץ להסיר בהזדמנות.
  const baselinePermissions = []
  for (const permission of declared) {
    if (!BASELINE_PERMISSIONS.has(permission)) continue
    baselinePermissions.push({
      permission,
      message: `ההרשאה "${permission}" ניתנת כיום אוטומטית לכל תוסף — אפשר להסירה מה-manifest`,
    })
  }

  // הרשאה מוצהרת חדשה מ-minAppVersion — אוצריא ישנה דוחה הרשאה לא מוכרת בהתקנה.
  const permissionVersionErrors = []
  for (const permission of declared) {
    const since = PERMISSION_MIN_VERSION[permission]
    if (!since) continue
    try {
      if (compareCoreVersions(since, minAppVersion) > 0) {
        permissionVersionErrors.push({
          permission,
          since,
          message:
            `ההרשאה "${permission}" קיימת החל מגרסה ${since}, אך minAppVersion שהוצהר הוא ` +
            `${minAppVersion}. עדכן את minAppVersion ל-${since} לפחות`,
        })
      }
    } catch (_e) {
      // invalid minAppVersion format — reported by validateManifestFields
    }
  }

  // method חדש מ-minAppVersion יקרוס אצל משתמש בגרסה כזו.
  // Mirrors PluginExtendedValidator._checkMethodVersions.
  const methodVersionErrors = []
  const minVersions = spec.methodMinVersions || new Map()
  for (const [method, sources] of apiUsage) {
    const since = minVersions.get(method)
    if (!since) continue
    try {
      if (compareCoreVersions(since, minAppVersion) > 0) {
        methodVersionErrors.push({
          method,
          since,
          sources: [...sources],
          message:
            `התוסף משתמש ב-${method} הקיים החל מגרסה ${since}, אך minAppVersion שהוצהר הוא ` +
            `${minAppVersion}. עדכן את minAppVersion ל-${since} לפחות (קבצים: ${[...sources].join(', ')})`,
        })
      }
    } catch (_e) {
      // invalid minAppVersion format — reported by validateManifestFields
    }
  }

  const missingEventPermissions = []
  for (const event of eventUsage.keys()) {
    const permission = `events.subscribe:${event}`
    if (!spec.permissions.has(permission)) continue // not a permission-gated event
    if (BASELINE_PERMISSIONS.has(permission)) continue
    if (declared.has(permission)) continue
    missingEventPermissions.push({
      event,
      permission,
      message: `רישום ל-event "${event}" דורש את ההרשאה "${permission}" שלא הוכרזה ב-manifest`,
    })
  }

  return {
    apiUsage,
    eventUsage,
    unknownMethods,
    unknownEvents,
    missingPermissions,
    baselinePermissions,
    permissionVersionErrors,
    methodVersionErrors,
    missingEventPermissions,
  }
}

// ---- Network ----------------------------------------------------------------

// A host that looks local but is not in canonical form (127.1, 127.10.10.1,
// `localhost.`). Otzaria treats it as internet. An ordinary hostname that merely
// starts with `localhost` or `127` (localhost.example.com) is internet too.
const LOCAL_LOOKING_RE = /^(localhost\.|127(\.\d+){1,3}\.?)$/i

// Host used for permission classification, following Dart's Uri.host: strip
// userinfo/port and IPv6 brackets, decode only unreserved percent escapes,
// and preserve the address spelling (including expanded IPv6).
// `new URL()` is deliberately not used — WHATWG rewrites 127.1 and 127.0.0.01
// to 127.0.0.1, while Otzaria treats those spellings as internet.
function hostOf(url) {
  const match = /^https?:\/\/([^/?#]*)/i.exec(url)
  if (!match) return ''
  let authority = match[1]
  const at = authority.lastIndexOf('@')
  if (at >= 0) authority = authority.slice(at + 1)
  let host
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']')
    if (end < 0 || !/^(?::\d*)?$/.test(authority.slice(end + 1))) return ''
    host = authority.slice(1, end)
    if (isIP(host) !== 6) return ''
  } else {
    const colon = authority.indexOf(':')
    if (colon >= 0 && !/^:\d*$/.test(authority.slice(colon))) return ''
    host = colon >= 0 ? authority.slice(0, colon) : authority
    if (/[\[\]]/.test(host)) return ''
  }
  return host.replace(/%([\da-f]{2})/gi, (escaped, hex) => {
    const character = String.fromCharCode(parseInt(hex, 16))
    return /^[a-z\d._~-]$/i.test(character) ? character : escaped
  }).toLowerCase()
}

function isStrictNetworkVersion(minAppVersion) {
  try {
    return compareCoreVersions(minAppVersion, STRICT_NETWORK_PERMISSIONS_VERSION) >= 0
  } catch {
    // An invalid minAppVersion is reported by the manifest validator.
    return false
  }
}

/**
 * Port of PluginExtendedValidator._validateNetwork. Advisory (warnings) except
 * for plugins that require 0.9.98.1 or later, where network.access (internet)
 * and network.localhost (local services) are strictly separate: a destination
 * without its own permission is blocked at runtime, so the mismatch is an error.
 * `manifest` is normalized with buildManifest. Appends to the caller's error
 * and warning arrays, so the store can reuse this rule without code scanning.
 */
function validateNetwork({ manifest, declared, errors, warnings }) {
  const networkRequested =
    manifest.networkEnabled || declared.has('network.access') || declared.has('network.localhost')
  if (!networkRequested) return

  const allowlist = manifest.networkAllowlist
  if (!Array.isArray(allowlist) || allowlist.length === 0) {
    warnings.push(
      'התוסף מבקש גישת רשת (network.access / network.localhost / network.enabled) אך network.allowlist ריק. השדה הוא הצהרתי בלבד (התיעוד בפועל מוגדר באוצריא), אך מומלץ לפרט את הכתובות שבהן התוסף עושה שימוש לטובת שקיפות מול המשתמש'
    )
    return
  }

  const strictVersion = isStrictNetworkVersion(manifest.minAppVersion)
  const localEntries = []
  const remoteEntries = []
  for (const raw of allowlist) {
    if (typeof raw !== 'string') {
      warnings.push(`כתובת לא תקינה ב-network.allowlist: ${JSON.stringify(raw)} (מומלץ http(s) URL מלא, או שם host מקומי כמו 127.0.0.1)`)
      continue
    }
    const trimmed = raw.trim()
    // A bare local host is what Otzaria itself accepts (isLoopbackHost in
    // plugin_network_allowlist.dart); it allows any port on that address.
    if (isLoopbackHost(trimmed)) {
      localEntries.push(trimmed)
      continue
    }
    if (!/^https?:\/\//i.test(trimmed)) {
      warnings.push(`כתובת לא תקינה ב-network.allowlist: ${JSON.stringify(raw)} (מומלץ http(s) URL מלא, או שם host מקומי כמו 127.0.0.1)`)
      continue
    }
    if (trimmed.includes('*')) warnings.push(`network.allowlist אינו תומך ב-wildcard: ${trimmed}`)
    const host = hostOf(trimmed)
    if (host === '') continue
    if (isLoopbackHost(host)) {
      localEntries.push(trimmed)
    } else if (LOCAL_LOOKING_RE.test(host)) {
      warnings.push(
        `הכתובת ${trimmed} אינה מזוהה כמקומית — לשירות מקומי יש לכתוב localhost או 127.0.0.x בכתיבה עשרונית מלאה (למשל 127.0.0.1)`
      )
    } else {
      remoteEntries.push(trimmed)
    }
  }

  // A plugin whose network.enabled is off is blocked anyway; no point in warning
  // about permissions.
  if (strictVersion && manifest.networkEnabled !== true) return
  const declaresLocal = declared.has('network.localhost')
  const declaresRemote = declared.has('network.access')
  const version = STRICT_NETWORK_PERMISSIONS_VERSION

  if (localEntries.length > 0 && !declaresLocal) {
    const what = `ה-network.allowlist כולל יעד מקומי (${localEntries.join(', ')}) אך ההרשאה "network.localhost" לא הוצהרה`
    if (strictVersion) {
      errors.push(`${what}. בתוסף שדורש אוצריא ${version} ומעלה "network.access" היא גישה לאינטרנט בלבד ואינה מכסה יעד מקומי`)
    } else if (declaresRemote) {
      warnings.push(`${what}. כרגע "network.access" מכסה אותו, אך מאוצריא ${version} הוא ייחסם — הצהר גם על "network.localhost"`)
    } else {
      warnings.push(`${what}, ולכן היעד המקומי ייחסם`)
    }
  }
  if (remoteEntries.length > 0 && !declaresRemote) {
    const what = `ה-network.allowlist כולל יעד אינטרנט (${remoteEntries.join(', ')}) אך ההרשאה "network.access" לא הוצהרה`
    if (strictVersion) {
      errors.push(`${what}. "network.localhost" היא גישה למחשב המקומי בלבד ואינה מתירה גישה לאינטרנט`)
    } else {
      warnings.push(`${what}. "network.localhost" היא גישה למחשב המקומי בלבד ואינה מתירה גישה לאינטרנט, ולכן היעד ייחסם`)
    }
  }
}

// ---- Extended validation entry point ----------------------------------------

/**
 * Extended (non-blocking) validation: network advisories, unknown API/event
 * usage, missing permissions, and design compliance.
 * Port of PluginExtendedValidator.validate.
 *
 * @param {object} args
 * @param {object} args.manifest normalized manifest
 * @param {Map<string,string>} args.files map of relative name -> text contents
 * @param {{permissions:Set,apiMethods:Set,methodMinVersions:Map,events:Set}} args.spec merged API spec
 * @returns {{errors:string[], warnings:string[], design:{compliant:boolean,violations:string[]}, platforms:object}}
 */
function runExtendedValidation({ manifest, files, spec }) {
  const errors = []
  const warnings = []
  const declared = new Set(manifest.permissions)

  validateNetwork({ manifest, declared, errors, warnings })

  // Blocking: a broken `when` on a startup contribution is rejected at install.
  for (const err of validateWhenConditions({ manifest, spec })) errors.push(err)

  // Blocking: a headless plugin with no way to run is rejected at install.
  for (const err of validateHeadless({ manifest })) errors.push(err)

  // Blocking: Otzaria refuses to install the plugin.
  for (const err of validateToolTabFlags({ manifest })) errors.push(err)

  const usage = analyzeApiUsage({ manifest, files, spec })

  for (const f of usage.unknownMethods) warnings.push(f.message)
  for (const f of usage.unknownEvents) warnings.push(f.message)
  for (const f of usage.missingPermissions) warnings.push(f.message)
  for (const f of usage.baselinePermissions) warnings.push(f.message)
  for (const f of usage.permissionVersionErrors) errors.push(f.message)
  for (const f of usage.methodVersionErrors) errors.push(f.message)
  for (const f of usage.missingEventPermissions) warnings.push(f.message)

  // Platform inference cannot prove control flow or fallbacks. Keep its findings
  // separate from warnings so --fail-on-warnings does not reject guarded code.
  const platforms = analyzePlatforms({
    manifest,
    files,
    apiUsage: usage.apiUsage,
    stripComments: stripCommentsForScan,
  })

  let design = { compliant: false, violations: [] }
  try {
    const styleFiles = new Map()
    for (const [name, text] of files) {
      if (isStyleLikeFile(name)) styleFiles.set(name, text)
    }
    design = checkDesignCompliance(styleFiles)
  } catch (_e) {
    // design scan is best-effort; never fatal
  }

  return { errors, warnings, design, platforms }
}

module.exports = {
  runExtendedValidation,
  validateNetwork,
  validateToolTabFlags,
  analyzeApiUsage,
  checkDesignCompliance,
  scanCodeForApiUsage,
  stripCommentsForScan,
  isCodeLikeFile,
  isStyleLikeFile,
}
