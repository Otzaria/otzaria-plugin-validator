'use strict'

// ---- פלטפורמות נתמכות -------------------------------------------------------
//
// השדה האופציונלי `platforms` במניפסט מצהיר על מערכות ההפעלה שבהן התוסף עובד:
//
//   "platforms": ["windows", "linux", "macos"]
//
// שדה חסר = "לא הוצהר" (התוסף נחשב מיועד לכל הפלטפורמות). אם הוצהר — מערך
// לא-ריק, בלי כפילויות, של ערכים מתוך PLATFORMS. אלה בדיוק הערכים ש-Dart מחזיר
// ב-Platform.operatingSystem, וש-`app.getInfo` / `plugin.boot` (payload.app.platform)
// מוסרים לתוסף (docs/plugin-sdk/README.md:256).
//
// מעבר לבדיקת הצורה, הוולידטור מסיק פלטפורמות מהקוד: סריקה סטטית של קריאות
// `Otzaria.call('x')` (אותה סריקה של analyzeApiUsage) מול PLATFORM_LIMITED_METHODS
// להלן. זו בדיקת זמינות API בלבד: היא אינה מוכיחה שקריאה מסוימת מתבצעת בכל
// פלטפורמה, או שהקוד מטפל בכישלון. הממצאים הם notices, גם ב-fail-on-warnings.

const PLATFORMS = Object.freeze(['windows', 'linux', 'macos', 'android', 'ios'])
const PLATFORM_SET = new Set(PLATFORMS)
const DESKTOP_PLATFORMS = Object.freeze(['windows', 'linux', 'macos'])

// מתודות SDK שאינן זמינות בכל הפלטפורמות. מקור האמת הוא קוד אוצריא — כל רשומה
// מצטטת את המקום (Otzaria/otzaria@dev). `unsupported` = הקריאה נכשלת בשאר
// הפלטפורמות; מתודה שרק מחזירה תוצאה דלה יותר ("degraded") אינה כאן, אלא
// ב-PLATFORM_NOTES, ואינה משנה את הסקת הפלטפורמות.
const PLATFORM_LIMITED_METHODS = Object.freeze({
  // lib/plugins/services/plugin_shortcut_service.dart (createShortcut) — Windows/macOS/Linux,
  // ואחרת 'error.unsupported: shortcuts are available on desktop only'.
  'shortcut.create': Object.freeze({
    platforms: DESKTOP_PLATFORMS,
    reason: 'קיצורי דרך זמינים בדסקטופ בלבד',
  }),
  // lib/plugins/services/plugin_print_service.dart (isSupported) =
  // Windows||macOS||iOS||Linux, אחרת 'error.unsupported_platform' (כלומר לא באנדרואיד).
  // נקרא מ-ui.print / ui.exportPdf ב-plugin_bridge_adapter.dart.
  'ui.print': Object.freeze({
    platforms: Object.freeze(['windows', 'linux', 'macos', 'ios']),
    reason: 'יצירת PDF מה-WebView אינה נתמכת באנדרואיד',
  }),
  'ui.exportPdf': Object.freeze({
    platforms: Object.freeze(['windows', 'linux', 'macos', 'ios']),
    reason: 'יצירת PDF מה-WebView אינה נתמכת באנדרואיד',
  }),
})

// מגבלות שאינן "הקריאה נכשלת" — מוצגות כהערה בלבד ואינן משפיעות על ההסקה.
const PLATFORM_NOTES = Object.freeze({
  // lib/plugins/services/plugin_shortcut_service.dart (_rejectStartMenu).
  'shortcut.create': "אם משתמשים ב-location: 'startMenu', הוא נתמך ב-Windows בלבד",
  // lib/plugins/services/installed_fonts.dart: Windows uses GDI; recent versions
  // also use AppFonts on macOS/Linux and imported fonts on iOS. Older releases
  // and unsupported platforms may return an empty list.
  'fonts.listInstalled': 'רשימת הגופנים תלויה בפלטפורמה ובגרסת אוצריא; יש לטפל גם בתוצאה families: []',
  // docs/plugin-sdk/API_REFERENCE.md, fs.pickUserFile / fs.resolveFileUrl.
  'fs.pickUserFile': 'אם מציגים PDF ב-<iframe> מובנה, התמיכה היא ב-Windows/macOS; ב-Linux/Android יש לרנדר עם PDF.js',
})

// Module loading also depends on the app version and the installed storage
// origin. Current Linux installs use an isolated origin, legacy installs keep
// file://. An OS-only list would misclassify valid Linux plugins.
// Sources: plugin_asset_scheme.dart (pluginAssetOriginFor), plugin_headless_shell.dart,
// docs/plugin-sdk/README.md, section "תוסף ללא ממשק".
const ES_IMPORT_RE = /(?:^|[;\n])\s*(?:import\s*(?:[\w*{$][^;\n]*?\bfrom\s*)?['"]|export\s+(?:\*|\{|default\b|const\b|let\b|var\b|function\b|class\b|async\b))/

// ---- Manifest field ---------------------------------------------------------

/**
 * Validate the raw `platforms` manifest value. Missing (`undefined`) is valid.
 * @returns {string[]} Hebrew error messages (blocking)
 */
function validatePlatformsField(raw) {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    return [`השדה "platforms" חייב להיות מערך של פלטפורמות (${PLATFORMS.join(', ')})`]
  }
  if (raw.length === 0) {
    return ['השדה "platforms" ריק. השמיטו אותו כדי לציין את כל הפלטפורמות, או פרטו לפחות פלטפורמה אחת']
  }
  const errors = []
  const seen = new Set()
  for (const value of raw) {
    if (typeof value !== 'string' || !PLATFORM_SET.has(value)) {
      errors.push(
        `ערך לא חוקי ב-"platforms": ${JSON.stringify(value)}. ערכים מותרים: ${PLATFORMS.join(', ')}`
      )
      continue
    }
    if (seen.has(value)) {
      errors.push(`הפלטפורמה "${value}" מופיעה פעמיים ב-"platforms"`)
    }
    seen.add(value)
  }
  return errors
}

/**
 * The declared platforms, normalized (known values only, deduped, canonical
 * order), or null when the field is missing / unusable.
 */
function normalizePlatforms(raw) {
  if (!Array.isArray(raw)) return null
  const set = new Set(raw.filter((v) => typeof v === 'string' && PLATFORM_SET.has(v)))
  if (set.size === 0) return null
  return PLATFORMS.filter((p) => set.has(p))
}

// ---- Inference --------------------------------------------------------------

const asText = (value) => (typeof value === 'string' ? value : value.toString('utf8'))

function intersect(a, b) {
  const set = new Set(b)
  return a.filter((p) => set.has(p))
}

/**
 * Cross-check detected SDK calls against the declared `platforms`. `inferred`
 * is only an advisory intersection of API availability, never a support
 * guarantee or a store filter. Control flow and fallbacks are not analyzed.
 * In particular, mentioning app.getInfo/.platform elsewhere proves no guard.
 *
 * @param {object} args
 * @param {object} args.manifest normalized manifest (buildManifest)
 * @param {Map<string,string|Buffer>} args.files relative name -> contents
 * @param {Map<string,Set<string>>} args.apiUsage method -> files (analyzeApiUsage)
 * @param {(text:string)=>string} [args.stripComments] e.g. stripCommentsForScan, so
 *   an import that only appears in a comment does not count
 */
function analyzePlatforms({ manifest, files, apiUsage, stripComments = (t) => t }) {
  const declared = normalizePlatforms(manifest.platforms)

  const texts = new Map()
  const textOf = (name) => {
    if (!texts.has(name)) {
      const raw = files.get(name)
      let text = ''
      try {
        text = raw == null ? '' : stripComments(asText(raw))
      } catch (_e) { /* unreadable */ }
      texts.set(name, text)
    }
    return texts.get(name)
  }

  // Record every detected use. A guard elsewhere in the file must not hide it.
  const limited = []
  for (const [method, info] of Object.entries(PLATFORM_LIMITED_METHODS)) {
    const sources = apiUsage && apiUsage.get(method)
    if (!sources || sources.size === 0) continue
    const sourceList = [...sources]
    limited.push({ method, platforms: [...info.platforms], reason: info.reason, sources: sourceList })
  }

  const notes = []
  // Module syntax is an advisory only: OS alone cannot establish support.
  if (manifest.headless && /\.m?js$/i.test(manifest.entrypoint || '') && files.has(manifest.entrypoint)) {
    if (ES_IMPORT_RE.test(textOf(manifest.entrypoint))) {
      notes.push({
        method: 'import/export (ES module)',
        sources: [manifest.entrypoint],
        message: 'זוהה import/export בקובץ כניסה ללא ממשק. טעינת מודולים תלויה בגרסת אוצריא ובמקור האחסון: Windows/macOS ובהתקנות Linux חדשות משתמשים בסכימת תוסף; התקנות Linux ותיקות ו-Android משתמשים בסקריפט רגיל. לתמיכה רחבה יש לארוז לקובץ JS יחיד ללא import/export',
      })
    }
  }

  let inferred = [...PLATFORMS]
  for (const entry of limited) {
    inferred = intersect(inferred, entry.platforms)
  }

  // Potential mismatch: a real guard or fallback may make the plugin portable.
  const mismatches = []
  if (declared) {
    for (const entry of limited) {
      const unsupported = declared.filter((p) => !entry.platforms.includes(p))
      if (unsupported.length === 0) continue
      mismatches.push({
        method: entry.method,
        platforms: unsupported,
        message:
          `התוסף מצהיר על ${unsupported.join(', ')} ב-"platforms", ונמצאה בו קריאה ל-${entry.method} ` +
          `שאינו נתמך שם (${entry.reason}; קבצים: ${entry.sources.join(', ')}). ` +
          'ודאו שהקריאה מוגנת בבדיקת פלטפורמה או שיש חלופה מתאימה. הסריקה אינה בודקת זרימת קוד ואינה קובעת שהתוסף אינו תואם',
      })
    }
  }

  // Suggest a declaration only after the author has checked guards/fallbacks.
  let suggestion = null
  if (!declared && inferred.length < PLATFORMS.length) {
    const reasons = limited.map((e) => e.method)
    suggestion = {
      platforms: inferred,
      message:
        inferred.length === 0
          ? `לקריאות ${reasons.join(', ')} אין פלטפורמה משותפת במפת הזמינות — בדקו הגנות וחלופות לפני הצהרת platforms`
          : `זמינות הקריאות ${reasons.join(', ')} משותפת ל-${inferred.join(', ')}. ` +
            `אם אין בקוד הגנות או חלופות לפלטפורמות אחרות, אפשר להצהיר במניפסט: "platforms": ${JSON.stringify(inferred)}`,
    }
  }

  for (const [method, note] of Object.entries(PLATFORM_NOTES)) {
    if (apiUsage && apiUsage.has(method)) notes.push({ method, message: `${method}: ${note}` })
  }

  return { declared, inferred, heuristic: true, limited, mismatches, suggestion, notes }
}

// תא "פלטפורמות" בטבלת הסיכום: מוצהר מול מוסק. 'כולן' = לא הוגבל.
function formatPlatformsCell(report) {
  if (!report) return '—'
  const list = (arr) => (arr.length === PLATFORMS.length ? 'כולן' : arr.length ? arr.join(', ') : 'אף אחת')
  const declared = report.declared ? list(report.declared) : 'לא הוצהר'
  const inferred = list(report.inferred)
  const flag = report.mismatches.length > 0 ? ' ⚠️' : ''
  return `הוצהר: ${declared} · אומדן זמינות API: ${inferred}${flag}`
}

module.exports = {
  formatPlatformsCell,
  PLATFORMS,
  DESKTOP_PLATFORMS,
  PLATFORM_LIMITED_METHODS,
  PLATFORM_NOTES,
  validatePlatformsField,
  normalizePlatforms,
  analyzePlatforms,
}
