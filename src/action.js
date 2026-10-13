'use strict'

const path = require('path')
const ga = require('./githubActions')
const { getApiSpec, mergeWithFallback, DEFAULT_SPEC_URL } = require('./apiSpec')
const { discoverPlugins } = require('./discover')
const { validateSource } = require('./validatePlugin')
const fs = require('fs')
const { buildOtzplugin } = require('./zipWriter')
const { StoreClient, pickStoreImage } = require('./publish')
const { replaceSummaryComment } = require('./prComment')
const { formatPlatformsCell } = require('./platforms')

function readInput(name, fallback = '') {
  const key = `INPUT_${name.toUpperCase().replace(/ /g, '_')}`
  const raw = process.env[key]
  return raw === undefined || raw === '' ? fallback : raw
}
function readBool(name, fallback = false) {
  const v = readInput(name, fallback ? 'true' : 'false').trim().toLowerCase()
  return v === 'true' || v === '1' || v === 'yes'
}

function workspaceRelative(p) {
  const ws = process.env.GITHUB_WORKSPACE
  if (!ws) return p
  const rel = path.relative(ws, p)
  return rel.startsWith('..') ? p : rel.replace(/\\/g, '/')
}

async function main() {
  const inputPath = readInput('path', '.')
  const failOnWarnings = readBool('fail-on-warnings', false)
  const appVersion = readInput('app-version', '').trim()
  const legacyApiUrl = readInput('api-reference-url', '').trim()
  const apiUrl = readInput('spec-url', '').trim() || DEFAULT_SPEC_URL

  ga.startGroup('מאחזר מפרט SDK רשמי מ-GitHub')
  if (legacyApiUrl) {
    ga.warning(
      "הקלט 'api-reference-url' אינו בשימוש יותר — המפרט נקרא מ-spec.json " +
      "ולא מ-API_REFERENCE.md. השתמש ב-'spec-url'."
    )
  }
  const rawSpec = await getApiSpec(apiUrl)
  const spec = mergeWithFallback(rawSpec)
  if (rawSpec.source === 'remote') {
    ga.info(`✓ מפרט ה-SDK נטען בזמן אמת מ-${apiUrl}`)
    ga.info(`  הרשאות: ${spec.permissions.size}, methods: ${spec.apiMethods.size}, events: ${spec.events.size}`)
  } else {
    // אינו אזהרה: העותק המצורף הוא אותו ארטיפקט שמתפרסם, ולכן התוצאה זהה.
    ga.info(
      `מפרט ה-SDK לא נטען מ-GitHub (${rawSpec.error || 'שגיאה לא ידועה'}); ` +
      'נעשה שימוש בעותק המצורף (src/spec.json) — אותו ארטיפקט, ולכן אותה ' +
      'תוצאה. ייתכן שחסרים בו APIים שנוספו לאחר גרסת הוולידטור.'
    )
  }
  ga.endGroup()

  let sources
  try {
    sources = discoverPlugins(inputPath)
  } catch (e) {
    ga.error(e.message)
    ga.setOutput('passed', 'false')
    ga.setOutput('total-plugins', '0')
    ga.setOutput('total-errors', '1')
    ga.setOutput('total-warnings', '0')
    ga.setOutput('platforms', '{}')
    process.exitCode = 1
    return
  }

  ga.info(`נמצאו ${sources.length} תוספים לבדיקה.`)

  const opts = {
    spec,
    appVersion: appVersion || null,
    skipAppVersion: appVersion === '',
  }

  let totalErrors = 0
  let totalWarnings = 0
  let totalDesign = 0
  const summaryRows = []
  const validated = []
  // id -> { declared, inferred, heuristic } — explicit declaration + advisory.
  const platformsOutput = Object.create(null)

  for (const source of sources) {
    let report
    try {
      report = validateSource(source, opts)
    } catch (e) {
      const file = workspaceRelative(source.file || source.root)
      ga.error(`כשל בקריאת התוסף: ${e.message}`, { file })
      totalErrors++
      summaryRows.push({ name: file, errors: 1, warnings: 0, design: 0, platforms: '—', status: '❌' })
      continue
    }
    validated.push({ source, report })

    const file = workspaceRelative(report.manifestFile)
    const displayName = report.manifest ? `${report.manifest.name} (${report.manifest.id})` : file

    ga.startGroup(`בדיקת תוסף: ${displayName}`)
    for (const err of report.errors) ga.error(err, { file, title: 'Otzaria plugin error' })
    for (const warn of report.warnings) ga.warning(warn, { file, title: 'Otzaria plugin warning' })

    if (report.design && report.design.violations.length > 0) {
      for (const v of report.design.violations) ga.notice(v, { file, title: 'Otzaria design guide' })
    }
    if (report.unreferenced && report.unreferenced.length > 0) {
      ga.notice(
        `${report.unreferenced.length} קבצים ייארזו אך לא נראים מופנים מ-manifest/HTML/CSS/JS — ` +
        `שקול להסירם (שים לב: הפניות דינמיות אינן מזוהות): ${report.unreferenced.join(', ')}`,
        { file, title: 'Otzaria unused files' }
      )
    }
    if (report.platforms) {
      const p = report.platforms
      ga.info(`פלטפורמות — ${formatPlatformsCell(p)}`)
      for (const mismatch of p.mismatches) ga.notice(mismatch.message, { file, title: 'Otzaria platforms' })
      if (p.suggestion) ga.notice(p.suggestion.message, { file, title: 'Otzaria platforms' })
      for (const n of p.notes) ga.notice(n.message, { file, title: 'Otzaria platforms' })
      platformsOutput[report.manifest.id] = { declared: p.declared, inferred: p.inferred, heuristic: true }
    }
    if (report.errors.length === 0 && report.warnings.length === 0) {
      ga.info('✓ עבר ללא שגיאות ואזהרות.')
    }
    if (report.design && report.design.compliant) {
      ga.info('✓ העיצוב תואם לתיעוד אוצריא.')
    }
    ga.endGroup()

    totalErrors += report.errors.length
    totalWarnings += report.warnings.length
    const designCount = report.design ? report.design.violations.length : 0
    totalDesign += designCount
    summaryRows.push({
      name: displayName,
      errors: report.errors.length,
      warnings: report.warnings.length,
      design: designCount,
      platforms: formatPlatformsCell(report.platforms),
      status: report.errors.length > 0 ? '❌' : (report.warnings.length > 0 ? '⚠️' : '✅'),
    })
  }

  // Step summary.
  let md = '## תוצאות בדיקת תוספי אוצריא\n\n'
  md += `מקור מפרט ה-API: **${rawSpec.source === 'remote' ? 'GitHub (זמן אמת)' : 'fallback מובנה'}**\n\n`
  md += '| תוסף | שגיאות | אזהרות | עיצוב | פלטפורמות | סטטוס |\n|---|---|---|---|---|---|\n'
  for (const r of summaryRows) {
    md += `| ${r.name} | ${r.errors} | ${r.warnings} | ${r.design} | ${r.platforms} | ${r.status} |\n`
  }
  ga.summary(md)
  await maybePostPrComment(md)

  ga.setOutput('total-plugins', String(sources.length))
  ga.setOutput('total-errors', String(totalErrors))
  ga.setOutput('total-warnings', String(totalWarnings))
  ga.setOutput('platforms', JSON.stringify(platformsOutput))

  const failed = totalErrors > 0 || (failOnWarnings && totalWarnings > 0)
  ga.setOutput('passed', failed ? 'false' : 'true')
  ga.setOutput('published', 'false')
  ga.setOutput('pending-approval', 'false')

  ga.info('')
  ga.info(
    `סיכום: ${sources.length} תוספים, ${totalErrors} שגיאות, ${totalWarnings} אזהרות, ${totalDesign} הערות עיצוב.`
  )

  if (totalErrors > 0) {
    ga.error(`הבדיקה נכשלה: נמצאו ${totalErrors} שגיאות חוסמות.`)
    process.exitCode = 1
    return
  }
  if (failOnWarnings && totalWarnings > 0) {
    ga.error(`הבדיקה נכשלה: נמצאו ${totalWarnings} אזהרות (fail-on-warnings פעיל).`)
    process.exitCode = 1
    return
  }
  ga.info('✓ כל התוספים עברו את הבדיקה.')
  process.exitCode = 0

  // Build the .otzplugin (when requested) and publish it (when enabled). The
  // build cache is shared so a plugin is packaged at most once even if both run.
  const buildCache = new Map()
  await maybeBuild(validated, buildCache)
  await maybePublish(validated, buildCache)
}

// Post/replace the single PR summary comment — only when pr-comment is
// enabled, and only on a pull_request(_target) event (there is no PR to
// comment on otherwise). Fork PRs get a read-only GITHUB_TOKEN regardless of
// the workflow's `permissions:` block, so a 403 here is expected and reduced
// to a warning rather than failing the whole validation run.
async function maybePostPrComment(markdown) {
  if (!readBool('pr-comment', false)) return
  const eventName = process.env.GITHUB_EVENT_NAME || ''
  if (!eventName.startsWith('pull_request')) {
    ga.info('pr-comment פעיל אך זו אינה הרצת pull_request — דילוג.')
    return
  }
  const token = readInput('github-token', '').trim()
  if (!token) {
    ga.warning('pr-comment פעיל אך github-token לא הוגדר — לא ניתן לפרסם תגובה.')
    return
  }

  let prNumber
  try {
    const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
    prNumber = event.pull_request && event.pull_request.number
  } catch (e) {
    ga.warning(`pr-comment: לא ניתן לקרוא את אירוע ה-PR (${e.message}).`)
    return
  }
  if (!prNumber) {
    ga.warning('pr-comment: לא נמצא מספר PR באירוע.')
    return
  }

  const repo = process.env.GITHUB_REPOSITORY || ''
  const apiBase = `${process.env.GITHUB_API_URL || 'https://api.github.com'}/repos/${repo}`
  const runUrl = repo && process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : ''

  try {
    await replaceSummaryComment({ token, apiBase, prNumber, markdown, runUrl })
    ga.info('✓ תגובת הסיכום פורסמה על ה-PR.')
  } catch (e) {
    ga.warning(`פרסום תגובת הסיכום ל-PR נכשל (בדוק permissions: pull-requests: write): ${e.message}`)
  }
}

// Package a single plugin directory into a .otzplugin, set the plugin-file /
// sha256 outputs, and cache the result by plugin root so build + publish share
// one build. Returns the built info.
function buildPluginFor(source, report, cache) {
  if (cache && cache.has(source.root)) return cache.get(source.root)
  const manifest = report.manifest
  const outputName = readInput('output', '').trim() || `${manifest.id}-${manifest.version}.otzplugin`
  const built = buildOtzplugin(source.root, path.resolve(source.root, '..', outputName), manifest)
  const excludedNote = built.excludedCount ? `, ${built.excludedCount} מוחרגים (.otzignore)` : ''
  ga.info(`נבנה ${path.basename(built.path)} — ${built.fileCount} קבצים${excludedNote}, ${built.bytes} בתים`)
  if (built.metadataExcluded.length) {
    ga.info(
      `${built.metadataExcluded.length} קבצי מטא-דאטה הוחרגו: ${built.metadataExcluded.join(', ')}` +
        ' (החזרה לארכיון: שורת "!<נתיב>" ב-.otzignore)',
    )
  }
  ga.info(`SHA-256: ${built.sha256}`)
  ga.setOutput('plugin-file', built.path)
  ga.setOutput('sha256', built.sha256)
  if (cache) cache.set(source.root, built)
  return built
}

// Build the .otzplugin without publishing — only when build=true. Unlike
// publishing, this needs no credentials and runs on pull_request events too, so
// the artifact is available to upload (actions/upload-artifact, release, etc.).
async function maybeBuild(validated, cache) {
  if (!readBool('build', false)) return
  const dirPlugins = validated.filter((v) => v.source.kind === 'dir' && v.report.manifest)
  if (dirPlugins.length === 0) {
    ga.warning('build פעיל אך לא נמצאה תיקיית תוסף עם manifest לבנייה. דלג על הבנייה.')
    return
  }
  ga.startGroup('בניית קובץ .otzplugin')
  try {
    for (const { source, report } of dirPlugins) buildPluginFor(source, report, cache)
  } catch (e) {
    ga.error(`בניית הקובץ נכשלה: ${e.message}`)
    process.exitCode = 1
  } finally {
    ga.endGroup()
  }
}

// Resolve screenshot input paths (comma/newline separated), relative to the
// plugin dir first, then the repo root. Used on first publish (create), and on
// updates when update-screenshots is on. A path found in neither place is
// dropped with a warning rather than silently — on an update a typo would
// otherwise replace the store gallery with fewer images than intended.
function resolveScreenshots(raw, pluginRoot) {
  const found = []
  for (const rel of raw.split(/[\n,]/).map((s) => s.trim()).filter(Boolean)) {
    const inPlugin = path.resolve(pluginRoot, rel)
    const inRepo = path.resolve(process.cwd(), rel)
    if (fs.existsSync(inPlugin)) found.push(inPlugin)
    else if (fs.existsSync(inRepo)) found.push(inRepo)
    else ga.warning(`צילום המסך "${rel}" לא נמצא (לא בתיקיית התוסף ולא בשורש המאגר) — מדלג עליו`)
  }
  return found
}

// Build each plugin and publish it to the store — only when enabled (auto =
// secrets present) and never on a pull_request event, to keep credentials away
// from fork PRs. Identifies plugins by their manifest id (resolve), so no
// store id is needed; falls back to create (upload) on first publish.
async function maybePublish(validated, buildCache) {
  const mode = readInput('publish', 'auto').trim().toLowerCase()
  if (mode === 'false' || mode === 'off' || mode === 'no') return

  const user = readInput('otzaria-user', '').trim()
  const password = readInput('otzaria-password', '').trim()
  const explicitId = readInput('otzaria-plugin-id', '').trim()
  const baseUrl = readInput('base-url', 'https://otzaria.org').trim()
  const credsPresent = user !== '' && password !== ''

  if (mode === 'auto' && !credsPresent) return // validate-only, no credentials configured

  const eventName = process.env.GITHUB_EVENT_NAME || ''
  if (eventName === 'pull_request' || eventName === 'pull_request_target') {
    ga.warning('פרסום לחנות מבוטל באירוע pull_request מטעמי אבטחה. הפעל פרסום רק על push/tag/release.')
    return
  }
  if (!credsPresent) {
    ga.error('פרסום הופעל אך חסרים סודות: נדרשים otzaria-user ו-otzaria-password.')
    process.exitCode = 1
    return
  }

  const dirPlugins = validated.filter((v) => v.source.kind === 'dir' && v.report.manifest)
  if (dirPlugins.length === 0) {
    ga.error('פרסום לחנות דורש תיקיית תוסף אחת לפחות עם manifest. הצבע עליה עם הקלט path.')
    process.exitCode = 1
    return
  }
  if (explicitId && dirPlugins.length > 1) {
    ga.error('otzaria-plugin-id ניתן רק כשמפרסמים תוסף יחיד. השמט אותו כדי לזהות לפי ה-id שב-manifest.')
    process.exitCode = 1
    return
  }

  const syncMetadata = readBool('sync-metadata', true)
  const force = readBool('force', false)
  const description = readInput('description', '').trim()
  const screenshotsRaw = readInput('screenshots', '')
  const reportsConsent = readBool('reports-consent', false)
  const updateScreenshots = readBool('update-screenshots', false)
  const imageInput = readInput('image', '')
  const descriptionFile = readInput('description-file', '').trim()
  const updateDescription = readBool('update-description', false)
  const updateImage = readBool('update-image', false)

  const client = new StoreClient(baseUrl, (m) => ga.info(m))
  try {
    await client.login(user, password)
  } catch (e) {
    ga.error(`התחברות לחנות נכשלה: ${e.message}`)
    process.exitCode = 1
    return
  }

  let anyPublished = false
  let anyPending = false
  for (const { source, report } of dirPlugins) {
    const manifest = report.manifest
    ga.startGroup(`פרסום לחנות: ${manifest.name} (${manifest.version})`)
    try {
      const built = buildPluginFor(source, report, buildCache)

      // Determine the store id: explicit input, or resolve by manifest id.
      let id = explicitId || null
      if (!id) {
        const r = await client.resolveId(manifest.id)
        if (r.exists && r.owned === false) {
          throw new Error(`קיים בחנות תוסף עם id "${manifest.id}" שאינו בבעלות חשבון זה`)
        }
        if (r.exists) id = r.id
      }

      // תמונת התוסף: בדחיפה ראשונה תמיד (קלט image, או ה-icon מה-manifest);
      // בעדכון — רק עם update-image, כדי לא לדרוס תמונה שנערכה באתר.
      const picked = pickStoreImage({
        imageInput, pluginRoot: source.root, repoRoot: process.cwd(),
        manifestIcon: manifest.raw && typeof manifest.raw.icon === 'string' ? manifest.raw.icon : null,
      })
      if (picked.warning) ga.warning(picked.warning)

      // תיאור מלא מקובץ (טקסט; ירידות שורה נשמרות בחנות). בדחיפה ראשונה — אם אין קלט description;
      // בעדכון — רק עם update-description, כדי לא לדרוס תיאור שנערך באתר.
      let longDescription = description
      if (descriptionFile) {
        const found = [path.resolve(source.root, descriptionFile), path.resolve(process.cwd(), descriptionFile)].find((f) => fs.existsSync(f))
        if (found) longDescription = longDescription || fs.readFileSync(found, 'utf8').replace(/\r\n?/g, '\n').trim()
        else ga.warning(`קובץ התיאור "${descriptionFile}" לא נמצא — מדלג עליו`)
      }

      let res
      if (id) {
        // צילומי מסך בעדכון — רק באישור מפורש (update-screenshots), כי הם מחליפים
        // את כל הגלריה בחנות: מי שהשאיר את הקלט screenshots מהדחיפה הראשונה
        // וערך מאז את התמונות באתר לא יידרס בלי שביקש.
        let screenshots = []
        if (updateScreenshots) {
          screenshots = resolveScreenshots(screenshotsRaw, source.root)
          if (!screenshots.length) {
            throw new Error('update-screenshots מופעל אך לא נמצא אף צילום מסך בקלט screenshots')
          }
        }
        res = await client.edit({ id, pluginFile: built.path, manifest, syncMetadata, force, screenshots, image: updateImage ? picked.path : null, description: updateDescription ? longDescription : null })
      } else {
        const screenshots = resolveScreenshots(screenshotsRaw, source.root)
        res = await client.upload({ pluginFile: built.path, manifest, description: longDescription, screenshots, tags: [], reportsConsent, image: picked.path })
        if (res.storeId) ga.info(`מזהה התוסף החדש בחנות: ${res.storeId}`)
      }

      if (res.published) anyPublished = true
      if (res.pendingApproval) anyPending = true
      if (res.published && res.pendingApproval) ga.notice(res.message)
      else ga.info(`✓ ${res.message}`)
    } catch (e) {
      ga.error(`פרסום לחנות נכשל: ${e.message}`)
      process.exitCode = 1
    } finally {
      ga.endGroup()
    }
  }

  ga.setOutput('published', anyPublished ? 'true' : 'false')
  ga.setOutput('pending-approval', anyPending ? 'true' : 'false')
}

main().catch((e) => {
  ga.error(`שגיאה לא צפויה: ${e && e.stack ? e.stack : e}`)
  process.exitCode = 1
})
