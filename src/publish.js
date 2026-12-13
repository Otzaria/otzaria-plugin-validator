'use strict'

const fs = require('fs')
const path = require('path')

// Publish a plugin update to the Otzaria store. Mirrors the browser flow,
// since the store has no token-based API: fetch a CSRF token, log in via the
// NextAuth credentials provider to get a session cookie, then PUT the update.
//
// NOTE: this depends on NextAuth internals (cookie names, the /api/auth/csrf
// and /callback/credentials endpoints). A NextAuth major upgrade on the site
// could break it.

// Minimal cookie jar: keep the latest value per cookie name across requests.
class CookieJar {
  constructor() {
    this.cookies = new Map()
  }
  store(response) {
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : []
    for (const raw of setCookies) {
      const pair = raw.split(';')[0]
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      if (value === '' || value === 'deleted') this.cookies.delete(name)
      else this.cookies.set(name, value)
    }
  }
  header() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }
}

// כשל רשת רגעי מול השרת (undici זורק TypeError "fetch failed" לפני שהתקבלה
// תגובה כלשהי) הפיל ריצת פרסום שלמה מיד אחרי שהוולידציה עברה. לכן ניסיון חוזר
// עם השהיה גדלה — אבל רק כשה-fetch עצמו נזרק: תגובת HTTP שהתקבלה, גם שגויה,
// לעולם לא מנוסה שוב כאן (בזה מטפלים הקוראים), כדי לא לשלוח PUT פעמיים.
const retryConfig = { attempts: 3, baseDelayMs: 2000 }

async function fetchWithCookies(jar, url, options = {}) {
  const headers = { ...(options.headers || {}) }
  const cookie = jar.header()
  if (cookie) headers.cookie = cookie
  let lastErr
  for (let attempt = 1; attempt <= retryConfig.attempts; attempt++) {
    try {
      const res = await fetch(url, { ...options, headers })
      jar.store(res)
      return res
    } catch (e) {
      lastErr = e
      if (attempt < retryConfig.attempts) {
        await new Promise((r) => setTimeout(r, retryConfig.baseDelayMs * attempt))
      }
    }
  }
  throw lastErr
}

// Resolve the multipart text fields for the update PUT. Pure (no I/O) so it can
// be unit-tested. The long store description and tags are always preserved.
function resolveUpdateFields({ manifest, current, syncMetadata }) {
  const raw = manifest.raw || {}
  const pick = (manifestVal, currentVal) => {
    const v = (manifestVal == null ? '' : String(manifestVal)).trim()
    return v !== '' ? v : (currentVal == null ? '' : String(currentVal))
  }

  let name, author, shortDescription, status, compatibleWith, homepage, requiresNetwork
  if (syncMetadata) {
    name = pick(manifest.name, current.name)
    author = pick(raw.author, current.author)
    shortDescription = pick(raw.description, current.shortDescription)
    status = pick(raw.stability, current.status) || 'stable'
    compatibleWith = pick(manifest.minAppVersion, current.compatibleWith)
    homepage = pick(raw.homepage, current.homepage)
    requiresNetwork = (raw.network && raw.network.enabled === true) || current.requiresNetwork === true
  } else {
    name = current.name ?? ''
    author = current.author ?? ''
    shortDescription = current.shortDescription ?? ''
    status = current.status ?? 'stable'
    compatibleWith = current.compatibleWith ?? ''
    homepage = current.homepage ?? ''
    requiresNetwork = current.requiresNetwork === true
  }

  return {
    name,
    shortDescription,
    description: current.description ?? '',
    version: manifest.version,
    status,
    author,
    compatibleWith,
    requiresNetwork: requiresNetwork ? 'true' : 'false',
    tags: JSON.stringify(Array.isArray(current.tags) ? current.tags : []),
    homepage,
  }
}

const IMAGE_CONTENT_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }
function imageContentType(file) {
  const ext = path.extname(file).slice(1).toLowerCase()
  return IMAGE_CONTENT_TYPES[ext] || 'application/octet-stream'
}

// מגבלת החנות (MAX_SCREENSHOTS באתר) — נבדקת כאן מראש כדי שהכשל יהיה ברור
// ולא 400 גנרי אחרי שהקובץ כבר נבנה ונשלח.
const MAX_SCREENSHOTS = 10
// Otzaria_Website: src/lib/pluginLimits.js and src/lib/pluginSubmission.js.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_DESCRIPTION_CHARS = 10000
const MAX_DESCRIPTION_FILE_BYTES = 64 * 1024

function appendScreenshots(form, screenshots) {
  if (screenshots.length > MAX_SCREENSHOTS) {
    throw new Error(`יותר מדי צילומי מסך (${screenshots.length}) — החנות מקבלת עד ${MAX_SCREENSHOTS}`)
  }
  for (const shot of screenshots) {
    form.append('screenshots', new Blob([fs.readFileSync(shot)], { type: imageContentType(shot) }), path.basename(shot))
  }
}

// תמונת התוסף בחנות (imageFile) — נפרדת מצילומי המסך. החנות מקבלת png/jpeg/webp/gif.
function appendImage(form, image) {
  if (!image) return
  assertStoreImage(image)
  form.set('imageFile', new Blob([fs.readFileSync(image)], { type: imageContentType(image) }), path.basename(image))
}

function assertStoreImage(file) {
  if (!IMAGE_CONTENT_TYPES[path.extname(file).slice(1).toLowerCase()]) {
    throw new Error(`תמונת התוסף "${path.basename(file)}" אינה png/jpeg/webp/gif`)
  }
  const stat = fs.statSync(file)
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`תמונת התוסף "${path.basename(file)}" חייבת להיות קובץ תמונה שאינו ריק`)
  }
  if (stat.size > MAX_IMAGE_BYTES) throw new Error('תמונת התוסף גדולה ממגבלת החנות: 5MB')
}

function isWithin(root, file) {
  const relative = path.relative(root, file)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/**
 * בוחר את קובץ תמונת התוסף לחנות: הקלט image אם ניתן (יחסית לתיקיית התוסף ואז
 * לשורש המאגר), ואחרת ה-icon שב-manifest — כך שתוסף עם אייקון מקבל תמונה בחנות
 * בלי הגדרה נוספת. מחזיר { path } או { path: null, warning }.
 */
function pickStoreImage({ imageInput, pluginRoot, repoRoot, manifestIcon }) {
  const rel = (imageInput || '').trim()
  const candidates = rel
    ? [path.resolve(pluginRoot, rel), path.resolve(repoRoot, rel)]
    : manifestIcon ? [path.resolve(pluginRoot, manifestIcon)] : []
  if (!candidates.length) return { path: null }
  // The implicit icon comes from plugin content, not an explicit publisher
  // input. Never let it select a file outside the plugin, including symlinks.
  if (!rel && !isWithin(path.resolve(pluginRoot), candidates[0])) {
    return { path: null, warning: 'ה-icon שב-manifest חייב להפנות לקובץ בתוך תיקיית התוסף — מדלג עליו' }
  }
  const found = candidates.find((c) => fs.existsSync(c))
  if (!found) {
    return { path: null, warning: `תמונת התוסף "${rel || manifestIcon}" לא נמצאה (לא בתיקיית התוסף ולא בשורש המאגר)` }
  }
  try {
    if (!rel && !isWithin(fs.realpathSync(pluginRoot), fs.realpathSync(found))) {
      throw new Error('ה-icon שב-manifest חייב להפנות לקובץ בתוך תיקיית התוסף')
    }
    assertStoreImage(found)
  } catch (e) {
    return { path: null, warning: e.message }
  }
  return { path: found }
}

function normalizeStoreDescription(value) {
  const description = String(value).replace(/\r\n?/g, '\n').trim()
  if (!description) throw new Error('התיאור המלא לחנות אינו יכול להיות ריק')
  if (description.length > MAX_DESCRIPTION_CHARS) {
    throw new Error(`תיאור מלא חייב להכיל לכל היותר ${MAX_DESCRIPTION_CHARS} תווים`)
  }
  return description
}

// Resolve only fields that will actually be sent. Inputs left in a release
// workflow must not read files or break later updates without their opt-in.
function resolvePublishMetadata({
  isUpdate, pluginRoot, repoRoot, manifestIcon, imageInput = '', updateImage = false,
  description = '', descriptionFile = '', updateDescription = false,
}) {
  const result = { image: null, description: null, warnings: [] }
  if (!isUpdate || updateImage) {
    const picked = pickStoreImage({ imageInput, pluginRoot, repoRoot, manifestIcon })
    if (!picked.path && (imageInput.trim() || updateImage)) {
      throw new Error(picked.warning || 'update-image מופעל אך לא הוגדר image או icon תקין ב-manifest')
    }
    result.image = picked.path
    if (picked.warning) result.warnings.push(`${picked.warning} — דילוג על תמונת החנות`)
  }
  if (!isUpdate || updateDescription) {
    if (description.trim()) {
      result.description = normalizeStoreDescription(description)
    } else if (descriptionFile.trim()) {
      const rel = descriptionFile.trim()
      const found = [path.resolve(pluginRoot, rel), path.resolve(repoRoot, rel)].find((f) => fs.existsSync(f))
      if (!found) throw new Error(`קובץ התיאור "${rel}" לא נמצא`)
      const stat = fs.statSync(found)
      if (!stat.isFile()) throw new Error(`קובץ התיאור "${rel}" אינו קובץ רגיל`)
      if (stat.size > MAX_DESCRIPTION_FILE_BYTES) throw new Error('קובץ התיאור גדול מדי (עד 64KB)')
      result.description = normalizeStoreDescription(fs.readFileSync(found, 'utf8'))
    } else if (isUpdate) {
      throw new Error('update-description מופעל אך לא הוגדר description או description-file עם תיאור מלא')
    }
  }
  return result
}

// A logged-in store session. One login, reused for resolve/edit/upload across
// any number of plugins. Mirrors the browser flow (no token API): CSRF →
// NextAuth credentials login → session cookie. Depends on NextAuth internals.
class StoreClient {
  constructor(baseUrl, log = () => {}) {
    this.base = (baseUrl || 'https://otzaria.org').replace(/\/+$/, '')
    this.jar = new CookieJar()
    this.log = log
    this.user = null
  }

  async login(user, password) {
    const csrfRes = await fetchWithCookies(this.jar, `${this.base}/api/auth/csrf`, {
      headers: { 'User-Agent': 'otzaria-plugin-validator-action' },
    })
    if (!csrfRes.ok) throw new Error(`קבלת CSRF נכשלה: HTTP ${csrfRes.status}`)
    const { csrfToken } = await csrfRes.json()
    if (!csrfToken) throw new Error('לא התקבל csrfToken מהשרת')

    await fetchWithCookies(this.jar, `${this.base}/api/auth/callback/credentials`, {
      method: 'POST',
      body: new URLSearchParams({ csrfToken, identifier: user, password, callbackUrl: `${this.base}/`, json: 'true' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      redirect: 'manual',
    })

    const sessionRes = await fetchWithCookies(this.jar, `${this.base}/api/auth/session`)
    const session = await sessionRes.json().catch(() => ({}))
    if (!session || !session.user) {
      throw new Error('ההתחברות נכשלה: session ריק (בדוק את OTZARIA_USER / OTZARIA_PASSWORD)')
    }
    this.user = session.user
    this.log(`מחובר כ-${session.user.email || session.user.name || 'משתמש'}`)
  }

  // Resolve a manifest id (pluginUid) to the store's _id. Returns
  // { exists, owned, id } — id only when owned by the logged-in user/admin.
  async resolveId(uid) {
    const res = await fetchWithCookies(this.jar, `${this.base}/api/plugins/resolve?uid=${encodeURIComponent(uid)}`)
    if (res.status === 404) return { exists: false } // endpoint missing on older sites
    if (!res.ok) throw new Error(`זיהוי התוסף לפי id נכשל: HTTP ${res.status}`)
    return res.json()
  }

  // נתיב הבעלים (/api/plugins/.../edit) ולא נתיב האדמין: ה-middleware של האתר
  // חוסם את /api/admin/* לכל מי שאינו מנהל עוד לפני בדיקת הבעלות, כך שמפתח
  // רגיל — גם כשהוא בעל התוסף — היה מקבל שם 403.
  editUrl(id) {
    return `${this.base}/api/plugins/${encodeURIComponent(id)}/edit`
  }

  // נתיב האדמין — fallback למנהל שמפרסם תוסף שאינו בבעלותו: נתיב הבעלים דוחה
  // אותו במכוון (403 עם הפניה לממשק הניהול), אך נתיב האדמין פתוח לו.
  adminEditUrl(id) {
    return `${this.base}/api/admin/plugins/${encodeURIComponent(id)}/edit`
  }

  // Update an existing plugin (PUT edit). Skips if the store already has the
  // version (unless force). See resolveUpdateFields for the admin-sync logic.
  // screenshots: when non-empty, REPLACES all of the plugin's store screenshots
  // (the store's edit route swaps the whole set; there is no per-image append).
  // image: when set, REPLACES the plugin's store image (imageFile).
  // description: when a string, REPLACES the plugin's long store description.
  async edit({ id, pluginFile, manifest, syncMetadata = true, force = false, screenshots = [], image = null, description = null }) {
    let url = this.editUrl(id)
    let currentRes = await fetchWithCookies(this.jar, url)
    if (currentRes.status === 403) {
      // ייתכן מנהל שאינו הבעלים — מנסים את נתיב האדמין לפני שמוותרים.
      const adminRes = await fetchWithCookies(this.jar, this.adminEditUrl(id))
      if (adminRes.ok) {
        url = this.adminEditUrl(id)
        currentRes = adminRes
        this.log('החשבון אינו בעל התוסף אך הוא מנהל — הפרסום ימשיך דרך נתיב הניהול')
      } else {
        throw new Error('אין בעלות על התוסף (403) — החשבון המחובר אינו בעל התוסף בחנות ואינו מנהל')
      }
    }
    if (currentRes.status === 404) throw new Error(`התוסף ${id} לא נמצא בחנות (404)`)
    if (!currentRes.ok) throw new Error(`שליפת התוסף הנוכחי נכשלה: HTTP ${currentRes.status}`)
    const current = await currentRes.json()
    this.log(`גרסה נוכחית בחנות: ${current.version} ← חדשה: ${manifest.version}`)

    if (!force && current.version === manifest.version) {
      return { published: false, skipped: true, pendingApproval: false, message: `החנות כבר בגרסה ${manifest.version} — דילוג (אפשר לכפות עם force)` }
    }

    const fields = resolveUpdateFields({ manifest, current, syncMetadata })
    if (description !== null && description !== undefined) {
      fields.description = normalizeStoreDescription(description)
      this.log('התיאור המלא בחנות יוחלף בתיאור מהמאגר')
    }
    const form = new FormData()
    for (const [k, v] of Object.entries(fields)) form.set(k, v)
    form.set('pluginFile', new Blob([fs.readFileSync(pluginFile)]), path.basename(pluginFile))
    appendScreenshots(form, screenshots)
    if (screenshots.length) this.log(`צילומי המסך בחנות יוחלפו ב-${screenshots.length} צילומים מהמאגר`)
    appendImage(form, image)
    if (image) this.log(`תמונת התוסף בחנות תוחלף ב-${path.basename(image)}`)

    const putRes = await fetchWithCookies(this.jar, url, { method: 'PUT', body: form })
    const result = await putRes.json().catch(() => ({}))
    this.log(`תגובת השרת (HTTP ${putRes.status}): ${JSON.stringify(result)}`)
    if (!putRes.ok) throw new Error(`העדכון נכשל: ${result && result.error ? result.error : `HTTP ${putRes.status}`}`)

    const pendingApproval = !!result.pendingApproval
    return {
      published: true,
      skipped: false,
      pendingApproval,
      message: pendingApproval
        ? `העדכון נדחף בהצלחה לגרסה ${manifest.version} וממתין לאישור מנהל לפני שיעלה לחנות`
        : `העדכון פורסם בחנות בגרסה ${manifest.version}`,
    }
  }

  // Create a new plugin (POST upload). The store requires at least one
  // screenshot — provide screenshot file paths — and the developer's explicit
  // consent to receive user bug reports by email (reportsConsent; the site
  // rejects a new plugin without it). The consent must come from the caller
  // (the reports-consent input), never defaulted on the developer's behalf.
  async upload({ pluginFile, manifest, description, screenshots = [], tags = [], reportsConsent = false, image = null }) {
    if (!reportsConsent) {
      throw new Error(
        "דחיפה ראשונה (יצירת תוסף חדש) מחייבת אישור קבלת דיווחים ממשתמשים למייל שלך — הוסף לשלב הפרסום את הקלט reports-consent: 'true'"
      )
    }
    if (!screenshots.length) {
      throw new Error('דחיפה ראשונה (יצירת תוסף חדש) מחייבת לפחות צילום מסך אחד — ספק אותו דרך הקלט screenshots')
    }
    const raw = manifest.raw || {}
    const form = new FormData()
    form.set('pluginFile', new Blob([fs.readFileSync(pluginFile)]), path.basename(pluginFile))
    form.set('description', normalizeStoreDescription(description || raw.description || ''))
    form.set('tags', JSON.stringify(Array.isArray(tags) ? tags : []))
    form.set('reportsConsent', 'true')
    appendScreenshots(form, screenshots)
    appendImage(form, image)

    const res = await fetchWithCookies(this.jar, `${this.base}/api/plugins/upload`, { method: 'POST', body: form })
    const result = await res.json().catch(() => ({}))
    this.log(`תגובת השרת (HTTP ${res.status}): ${JSON.stringify(result)}`)
    if (!res.ok) throw new Error(`יצירת התוסף נכשלה: ${result && result.error ? result.error : `HTTP ${res.status}`}`)

    return {
      published: true,
      created: true,
      skipped: false,
      pendingApproval: true, // a new plugin always awaits approval
      storeId: result.plugin && result.plugin.id ? result.plugin.id : null,
      message: `התוסף נוצר בחנות בגרסה ${manifest.version} וממתין לאישור מנהל`,
    }
  }
}

module.exports = {
  StoreClient, resolveUpdateFields, imageContentType, pickStoreImage, resolvePublishMetadata,
  CookieJar, retryConfig, MAX_SCREENSHOTS, MAX_IMAGE_BYTES, MAX_DESCRIPTION_CHARS,
}
