'use strict'

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { validateSource } = require('../src/validatePlugin')
const { checkDesignCompliance } = require('../src/extendedValidator')
const { buildManifest, validateManifestFields } = require('../src/manifestValidator')
const { extractZipFiles } = require('../src/zip')
const { buildOtzplugin } = require('../src/zipWriter')
const { analyzeReachability } = require('../src/reachability')
const { resolveUpdateFields, imageContentType, pickStoreImage, resolvePublishMetadata, StoreClient, retryConfig, MAX_SCREENSHOTS, MAX_IMAGE_BYTES, MAX_DESCRIPTION_CHARS } = require('../src/publish')
const { MARKER, buildCommentBody, replaceSummaryComment } = require('../src/prComment')
const {
  buildFallbackSpec,
  mergeWithFallback,
  parseSpecJson,
} = require('../src/apiSpec')
const vendoredSpec = require('../src/spec.json')
const { isBlockedSettingKey } = require('../src/knownApi')

const spec = mergeWithFallback(buildFallbackSpec())
const opts = { spec, appVersion: null, skipAppVersion: true }
const fx = (name) => path.join(__dirname, 'fixtures', name)

let passed = 0
let failed = 0
const pending = [] // טסטים אסינכרוניים — הסיכום ממתין להם לפני היציאה
function test(name, fn) {
  const pass = () => {
    passed++
    process.stdout.write(`  ✓ ${name}\n`)
  }
  const fail = (e) => {
    failed++
    process.stdout.write(`  ✗ ${name}\n    ${e.message}\n`)
  }
  try {
    const result = fn()
    if (result && typeof result.then === 'function') {
      pending.push(result.then(pass, fail))
    } else {
      pass()
    }
  } catch (e) {
    fail(e)
  }
}

// Build a minimal stored (uncompressed) ZIP for the reader test.
function makeStoredZip(files) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8')
    const data = Buffer.from(content, 'utf8')
    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(0, 8) // method = store
    lfh.writeUInt32LE(0, 14) // crc (reader ignores)
    lfh.writeUInt32LE(data.length, 18)
    lfh.writeUInt32LE(data.length, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    const local = Buffer.concat([lfh, nameBuf, data])

    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE(20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(0, 10) // method = store
    cdh.writeUInt32LE(data.length, 20)
    cdh.writeUInt32LE(data.length, 24)
    cdh.writeUInt16LE(nameBuf.length, 28)
    cdh.writeUInt32LE(offset, 42)
    centrals.push(Buffer.concat([cdh, nameBuf]))

    locals.push(local)
    offset += local.length
  }
  const localPart = Buffer.concat(locals)
  const centralPart = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(centrals.length, 8)
  eocd.writeUInt16LE(centrals.length, 10)
  eocd.writeUInt32LE(centralPart.length, 12)
  eocd.writeUInt32LE(localPart.length, 16)
  return Buffer.concat([localPart, centralPart, eocd])
}

process.stdout.write('Otzaria Plugin Validator — tests\n')

function withPublishFiles(fn) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'otz-publish-'))
  const pluginRoot = path.join(repoRoot, 'plugin')
  fs.mkdirSync(pluginRoot)
  const write = (name, data) => fs.writeFileSync(path.join(pluginRoot, name), data)
  try { fn({ repoRoot, pluginRoot }, write) } finally { fs.rmSync(repoRoot, { recursive: true, force: true }) }
}

test('store image: explicit path, repository fallback and manifest icon', () => {
  withPublishFiles((base, write) => {
    write('icon.png', 'image')
    write('logo.svg', '<svg/>')
    fs.writeFileSync(path.join(base.repoRoot, 'store.webp'), 'image')
    assert.deepStrictEqual(pickStoreImage({ ...base, manifestIcon: 'icon.png' }), { path: path.join(base.pluginRoot, 'icon.png') })
    assert.deepStrictEqual(pickStoreImage({ ...base, imageInput: 'store.webp', manifestIcon: 'icon.png' }), { path: path.join(base.repoRoot, 'store.webp') })
    assert.deepStrictEqual(pickStoreImage(base), { path: null })
    assert.match(pickStoreImage({ ...base, imageInput: 'gone.png' }).warning, /לא נמצאה/)
    assert.match(pickStoreImage({ ...base, manifestIcon: 'logo.svg' }).warning, /png\/jpeg/)
    assert.match(pickStoreImage({ ...base, manifestIcon: 'gone.png' }).warning, /לא נמצאה/)
    write('store.webp', 'plugin image')
    assert.strictEqual(pickStoreImage({ ...base, imageInput: 'store.webp' }).path, path.join(base.pluginRoot, 'store.webp'))
  })
})

test('store image: validates regular files and the 5MB limit before reading', () => {
  withPublishFiles((base, write) => {
    write('empty.png', '')
    fs.mkdirSync(path.join(base.pluginRoot, 'directory.png'))
    write('large.png', 'image')
    fs.truncateSync(path.join(base.pluginRoot, 'large.png'), MAX_IMAGE_BYTES + 1)
    for (const imageInput of ['empty.png', 'directory.png', 'large.png']) {
      const picked = pickStoreImage({ ...base, imageInput })
      assert.strictEqual(picked.path, null)
      assert.ok(picked.warning)
    }
    fs.truncateSync(path.join(base.pluginRoot, 'large.png'), MAX_IMAGE_BYTES)
    assert.ok(pickStoreImage({ ...base, imageInput: 'large.png' }).path)
  })
})

test('implicit manifest icon remains inside the plugin directory', () => {
  withPublishFiles((base) => {
    const outside = path.join(base.repoRoot, 'store.png')
    fs.writeFileSync(outside, 'image')
    for (const manifestIcon of ['../store.png', outside]) {
      assert.match(pickStoreImage({ ...base, manifestIcon }).warning, /בתוך תיקיית התוסף/)
    }
    // File symlinks require extra privileges on Windows; the CI runner is Linux.
    if (process.platform !== 'win32') {
      fs.symlinkSync(outside, path.join(base.pluginRoot, 'linked.png'))
      assert.match(pickStoreImage({ ...base, manifestIcon: 'linked.png' }).warning, /בתוך תיקיית התוסף/)
    }
    // An explicit publisher input may intentionally use a repository asset.
    assert.strictEqual(pickStoreImage({ ...base, imageInput: '../store.png' }).path, outside)
  })
})

test('publish metadata: ordinary updates never read unused media or description paths', () => {
  withPublishFiles((base) => {
    fs.mkdirSync(path.join(base.pluginRoot, 'description.txt'))
    assert.deepStrictEqual(resolvePublishMetadata({
      ...base, isUpdate: true, imageInput: 'missing.png', descriptionFile: 'description.txt',
    }), { image: null, description: null, warnings: [] })
  })
})

test('publish metadata: requested image and description updates cannot silently do nothing', () => {
  withPublishFiles((base, write) => {
    assert.throws(() => resolvePublishMetadata({ ...base, isUpdate: true, updateImage: true }), /update-image/)
    assert.throws(() => resolvePublishMetadata({ ...base, isUpdate: true, updateDescription: true }), /update-description/)
    assert.throws(() => resolvePublishMetadata({ ...base, isUpdate: false, imageInput: 'missing.png' }), /לא נמצאה/)
    assert.throws(() => resolvePublishMetadata({ ...base, isUpdate: true, updateDescription: true, descriptionFile: 'missing.txt' }), /לא נמצא/)
    write('icon.svg', '<svg/>')
    const optional = resolvePublishMetadata({ ...base, isUpdate: false, manifestIcon: 'icon.svg' })
    assert.strictEqual(optional.image, null)
    assert.strictEqual(optional.warnings.length, 1)
    assert.throws(() => resolvePublishMetadata({ ...base, isUpdate: true, updateImage: true, manifestIcon: 'icon.svg' }), /png\/jpeg/)
  })
})

test('publish metadata: create/update share text precedence, line breaks and repository fallback', () => {
  withPublishFiles((base, write) => {
    write('icon.png', 'image')
    fs.writeFileSync(path.join(base.repoRoot, 'description.txt'), '\ufeffשורה 1\r\n\r\nשורה 2\rשורה 3\n')
    for (const isUpdate of [false, true]) {
      const metadata = resolvePublishMetadata({
        ...base, isUpdate, updateDescription: true, updateImage: true,
        manifestIcon: 'icon.png', descriptionFile: 'description.txt',
      })
      assert.strictEqual(metadata.image, path.join(base.pluginRoot, 'icon.png'))
      assert.strictEqual(metadata.description, 'שורה 1\n\nשורה 2\nשורה 3')
      assert.deepStrictEqual(metadata.warnings, [])
    }
    const explicit = resolvePublishMetadata({ ...base, isUpdate: false, description: '  תיאור מפורש  ', descriptionFile: 'missing.txt' })
    assert.strictEqual(explicit.description, 'תיאור מפורש')
  })
})

test('publish metadata: description files must be regular, nonempty and within store limits', () => {
  withPublishFiles((base, write) => {
    const read = () => resolvePublishMetadata({ ...base, isUpdate: false, descriptionFile: 'description.txt' })
    fs.mkdirSync(path.join(base.pluginRoot, 'description.txt'))
    assert.throws(read, /קובץ רגיל/)
    fs.rmdirSync(path.join(base.pluginRoot, 'description.txt'))
    write('description.txt', ' \n ')
    assert.throws(read, /ריק/)
    write('description.txt', 'א'.repeat(MAX_DESCRIPTION_CHARS))
    assert.strictEqual(read().description.length, MAX_DESCRIPTION_CHARS)
    write('description.txt', 'א'.repeat(MAX_DESCRIPTION_CHARS + 1))
    assert.throws(read, /10000/)
    fs.truncateSync(path.join(base.pluginRoot, 'description.txt'), 64 * 1024 + 1)
    assert.throws(read, /64KB/)
  })
})

test('CLI documents description options and rejects missing new path arguments', () => {
  const { spawnSync } = require('child_process')
  const cli = path.join(__dirname, '..', 'src', 'cli.js')
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
  assert.strictEqual(help.status, 0)
  assert.ok(help.stdout.includes('--description-file') && help.stdout.includes('--update-description'))
  for (const flag of ['--image', '--description-file']) {
    const missing = spawnSync(process.execPath, [cli, flag, '--update-image'], { encoding: 'utf8' })
    assert.strictEqual(missing.status, 1)
    assert.ok(missing.stderr.includes(`${flag} requires a path`))
  }
})

test('valid plugin passes with no errors', () => {
  const r = validateSource({ kind: 'dir', root: fx('valid-plugin') }, opts)
  assert.deepStrictEqual(r.errors, [], `unexpected errors: ${r.errors.join(' | ')}`)
})

test('valid plugin is design-compliant', () => {
  const r = validateSource({ kind: 'dir', root: fx('valid-plugin') }, opts)
  assert.strictEqual(r.design.compliant, true, r.design.violations.join(' | '))
})

// חריג פס הכותרת: DESIGN_GUIDE מחייב שם px קשיחים (שלא יתנפחו עם גופן
// הקריאה), ולכן font-size ב-px מותר בסלקטור פס הכותרת בלבד.
test('font-size in px is allowed inside the top bar selector', () => {
  const files = new Map([['style.css', 'header.topbar .brand { font-size: 16px; }']])
  const d = checkDesignCompliance(files)
  assert.ok(
    !d.violations.some((v) => v.includes('font-size')),
    `unexpected font-size violation: ${d.violations.join(' | ')}`
  )
})

test('font-size in px is still blocked outside the top bar', () => {
  const files = new Map([['style.css', '.card { font-size: 16px; }']])
  const d = checkDesignCompliance(files)
  assert.ok(
    d.violations.some((v) => v.includes('font-size')),
    'expected a font-size violation outside the top bar'
  )
})

test('top-bar exception does not leak to the next rule', () => {
  const files = new Map([
    ['style.css', '.topbar { font-size: 16px; } .card { font-size: 18px; }'],
  ])
  const d = checkDesignCompliance(files)
  assert.ok(
    d.violations.some((v) => v.includes('font-size')),
    'expected the non-topbar rule to still be flagged'
  )
})

test('design rules allow inherited/system UI fonts from the generated SDK policy', () => {
  const css = [
    'body { color: var(--color-text); font-family: var(--font-main); }',
    ...vendoredSpec.designRules.fontFamilyKeywords.map((keyword, i) =>
      `.rule-${i} { font-family: ${keyword.toUpperCase()}; }`),
  ].join('\n')
  const report = checkDesignCompliance(new Map([['styles.css', css]]))
  assert.deepStrictEqual(report.violations, [])
  assert.strictEqual(report.compliant, true)
})

test('font-face is a definition; a hardcoded family in an ordinary rule is still reported', () => {
  const definitions = "@font-face { font-family: 'Book Font'; src: url('./book.woff2'); }\n" +
    '.page { color: var(--color-text); font-family: var(--font-main); }'
  const ok = checkDesignCompliance(new Map([['styles.css', definitions]]))
  assert.deepStrictEqual(ok.violations, [])
  const bad = checkDesignCompliance(new Map([['styles.css', `${definitions}\n.card { font-family: 'Book Font'; }`]]))
  assert.strictEqual(bad.violations.filter((message) => message.includes('font-family')).length, 1)
  assert.ok(bad.violations[0].endsWith(vendoredSpec.designRules.hints.fontFamily))
})

test('design guidance for dimensions comes from the same generated rules as the app', () => {
  const report = checkDesignCompliance(new Map([['styles.css',
    '.card { color: var(--color-text); font-size: 18px; border-radius: 12px; }',
  ]]))
  assert.ok(report.violations.some((message) => message.endsWith(vendoredSpec.designRules.hints.fontSizePx)))
  assert.ok(report.violations.some((message) => message.endsWith(vendoredSpec.designRules.hints.radiusPx)))
})

test('code scanner preserves regex character classes and URL strings while dropping comments', () => {
  const { scanCodeForApiUsage } = require('../src/extendedValidator')
  const code = [
    "const slash = /[/]/g; // Otzaria.call('library.getBook')",
    "const letters = /[a-z]+/i; /* Otzaria.call('library.getBooks') */",
    "const url = 'https://example.test/path'; Otzaria.call('app.getTheme')",
  ].join('\n')
  assert.deepStrictEqual([...scanCodeForApiUsage(code).methods], ['app.getTheme'])
})

test('invalid plugin produces blocking errors', () => {
  const r = validateSource({ kind: 'dir', root: fx('invalid-plugin') }, opts)
  const joined = r.errors.join('\n')
  assert.ok(r.errors.length >= 5, `expected many errors, got ${r.errors.length}`)
  assert.ok(joined.includes('מזהה התוסף אינו תקין'), 'missing id error')
  assert.ok(joined.includes('SemVer'), 'missing version error')
  assert.ok(joined.includes('האם התכוונת ל-"library.books.read"'), 'missing permission hint')
  assert.ok(joined.includes('הרשאה לא חוקית שנדרשת על ידי התוסף: totally.made.up'), 'missing invalid-perm error')
  assert.ok(joined.includes('toolTab.iconName'), 'missing iconName error')
  assert.ok(joined.includes('קובץ הכניסה does-not-exist.js לא נמצא'), 'missing entrypoint error')
})

test('blocking error when name exceeds 14 chars or description exceeds 150', () => {
  const base = { id: 'com.test.limits', name: 'ok', version: '1.0.0', entrypoint: 'index.html' }
  const validPerms = new Set()

  const longName = validateManifestFields({
    manifest: buildManifest({ ...base, name: 'name-is-way-too-long' }),
    validPermissions: validPerms,
  })
  assert.ok(longName.some((e) => e.includes('שם התוסף חייב להכיל לכל היותר 14 תווים')), 'missing name-length error')

  const longDesc = validateManifestFields({
    manifest: buildManifest({ ...base, description: 'א'.repeat(151) }),
    validPermissions: validPerms,
  })
  assert.ok(longDesc.some((e) => e.includes('תיאור קצר חייב להכיל לכל היותר 150 תווים')), 'missing description-length error')

  const titleMismatch = validateManifestFields({
    manifest: buildManifest({ ...base, name: 'שם', contributes: { toolTab: { title: 'כותרת אחרת' } } }),
    validPermissions: validPerms,
  })
  assert.ok(titleMismatch.some((e) => e.includes('השמות חייבים להיות זהים')), 'missing title!==name error')

  const emptyTitle = validateManifestFields({
    manifest: buildManifest({ ...base, name: 'שם', contributes: { toolTab: { title: '' } } }),
    validPermissions: validPerms,
  })
  assert.ok(emptyTitle.some((e) => e.includes('השמות חייבים להיות זהים')), 'empty title must be blocked')

  const ok = validateManifestFields({
    manifest: buildManifest({ ...base, name: 'בסדר גמור', description: 'א'.repeat(150), contributes: { toolTab: { title: 'בסדר גמור' } } }),
    validPermissions: validPerms,
  })
  assert.deepStrictEqual(ok, [], `unexpected errors: ${ok.join(' | ')}`)
})

test('stability חייב להיות stable/beta/experimental (חסר → ברירת מחדל stable)', () => {
  const base = { id: 'com.test.stability', name: 'ok', version: '1.0.0', entrypoint: 'index.html' }
  const validPerms = new Set()

  const bad = validateManifestFields({
    manifest: buildManifest({ ...base, stability: 'alpha' }),
    validPermissions: validPerms,
  })
  assert.ok(bad.some((e) => e.includes('stability')), 'missing stability error')

  const missing = validateManifestFields({
    manifest: buildManifest({ ...base }),
    validPermissions: validPerms,
  })
  assert.ok(!missing.some((e) => e.includes('stability')), 'missing stability must default to stable')

  for (const value of ['stable', 'beta', 'experimental']) {
    const r = validateManifestFields({
      manifest: buildManifest({ ...base, stability: value }),
      validPermissions: validPerms,
    })
    assert.ok(!r.some((e) => e.includes('stability')), `stability=${value} should pass`)
  }
})

test('invalid plugin skips extended validation when blocked', () => {
  const r = validateSource({ kind: 'dir', root: fx('invalid-plugin') }, opts)
  assert.deepStrictEqual(r.warnings, [])
})

test('warnings plugin has no errors but emits warnings', () => {
  const r = validateSource({ kind: 'dir', root: fx('warnings-plugin') }, opts)
  assert.deepStrictEqual(r.errors, [], `unexpected errors: ${r.errors.join(' | ')}`)
  const joined = r.warnings.join('\n')
  assert.ok(joined.includes('קריאה ל-API לא מוכר: totally.unknown.method'), 'missing unknown-api warning')
  assert.ok(joined.includes('רישום ל-event לא מוכר: made.up.event'), 'missing unknown-event warning')
  assert.ok(joined.includes('אך לא ביקש את ההרשאה "library.books.read"'), 'missing permission warning')
})

test('missing manifest reports a single blocking error', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'otz-'))
  const r = validateSource({ kind: 'dir', root: tmp }, opts)
  assert.ok(r.errors[0].includes('manifest.json לא נמצא'))
})

test('invalid JSON reports a parse error', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'otz-'))
  fs.writeFileSync(path.join(tmp, 'manifest.json'), '{ not json ')
  const r = validateSource({ kind: 'dir', root: tmp }, opts)
  assert.ok(r.errors[0].includes('אינו JSON תקין'))
})

test('missing required field reports fromJson error', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'otz-'))
  fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify({ id: 'x', name: 'y', version: '1.0.0' }))
  const r = validateSource({ kind: 'dir', root: tmp }, opts)
  assert.ok(r.errors[0].includes('PluginManifest'), r.errors.join(' | '))
})

test('declared background entrypoint that exists passes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'otz-'))
  fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, id: 'com.x.bg', name: 'bg', version: '1.0.0',
    entrypoint: 'index.html',
    contributes: { background: { entrypoint: 'background.html' } },
  }))
  fs.writeFileSync(path.join(tmp, 'index.html'), '<html dir="rtl" lang="he"></html>')
  fs.writeFileSync(path.join(tmp, 'background.html'), '<html dir="rtl" lang="he"></html>')
  const r = validateSource({ kind: 'dir', root: tmp }, opts)
  assert.deepStrictEqual(r.errors, [], r.errors.join(' | '))
})

test('declared-but-missing background entrypoint is a blocking error', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'otz-'))
  fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, id: 'com.x.bg2', name: 'bg', version: '1.0.0',
    entrypoint: 'index.html',
    contributes: { background: { entrypoint: 'background.html' } },
  }))
  fs.writeFileSync(path.join(tmp, 'index.html'), '<html dir="rtl" lang="he"></html>')
  const r = validateSource({ kind: 'dir', root: tmp }, opts)
  assert.ok(
    r.errors.some((e) => e.includes('קובץ הרקע background.html לא נמצא')),
    r.errors.join(' | ')
  )
})

test('zip reader round-trips stored entries', () => {
  const buf = makeStoredZip({ 'manifest.json': '{"id":"a"}', 'index.js': 'console.log(1)' })
  const files = extractZipFiles(buf)
  assert.strictEqual(files.get('manifest.json').toString('utf8'), '{"id":"a"}')
  assert.strictEqual(files.get('index.js').toString('utf8'), 'console.log(1)')
})

test('zip-based plugin validates end to end', () => {
  const buf = makeStoredZip({
    'manifest.json': JSON.stringify({
      schemaVersion: 1, id: 'com.example.z', name: 'z', version: '1.0.0',
      minAppVersion: '0.9.89',
      entrypoint: 'index.js', permissions: ['app.info.read'],
    }),
    'index.js': "Otzaria.call('app.getInfo')",
  })
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'otz-')), 'p.otzplugin')
  fs.writeFileSync(tmp, buf)
  const r = validateSource({ kind: 'zip', file: tmp }, opts)
  assert.deepStrictEqual(r.errors, [], r.errors.join(' | '))
})

test('zipWriter builds a deflate archive that the reader round-trips', () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'otz-')), 'built.otzplugin')
  const res = buildOtzplugin(fx('valid-plugin'), out)
  assert.ok(res.fileCount >= 3, `expected >=3 files, got ${res.fileCount}`)
  assert.match(res.sha256, /^[0-9a-f]{64}$/)
  const files = extractZipFiles(fs.readFileSync(out))
  const manifest = JSON.parse(files.get('manifest.json').toString('utf8'))
  assert.strictEqual(manifest.id, 'com.example.hello')
  assert.ok(files.get('index.js').toString('utf8').includes('app.getInfo'))
})

test('built archive passes validation end to end', () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'otz-')), 'built.otzplugin')
  buildOtzplugin(fx('valid-plugin'), out)
  const r = validateSource({ kind: 'zip', file: out }, opts)
  assert.deepStrictEqual(r.errors, [], r.errors.join(' | '))
})

test('zipWriter skips dev directories', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'otz-'))
  fs.writeFileSync(path.join(tmp, 'manifest.json'), '{"id":"x"}')
  fs.mkdirSync(path.join(tmp, 'node_modules'))
  fs.writeFileSync(path.join(tmp, 'node_modules', 'junk.js'), 'x')
  fs.mkdirSync(path.join(tmp, '.git'))
  fs.writeFileSync(path.join(tmp, '.git', 'config'), 'x')
  const out = path.join(tmp, 'out.otzplugin')
  buildOtzplugin(tmp, out)
  const files = extractZipFiles(fs.readFileSync(out))
  assert.ok(files.has('manifest.json'))
  assert.ok(![...files.keys()].some((n) => n.includes('node_modules') || n.includes('.git')))
})

test('reachability flags unreferenced files but keeps imported ones', () => {
  const allNames = ['manifest.json', 'index.html', 'js/app.js', 'css/style.css', 'assets/logo.png', 'orphan.js', 'leftover.txt']
  const texts = new Map([
    ['manifest.json', '{}'],
    ['index.html', '<html><link href="css/style.css"><script src="js/app.js"></script></html>'],
    ['js/app.js', "import './nothing'"],
    ['css/style.css', 'body{background:url(../assets/logo.png)}'],
  ])
  const manifest = { entrypoint: 'index.html', raw: {} }
  const { unreferenced } = analyzeReachability({ allNames, texts, manifest })
  assert.ok(unreferenced.includes('orphan.js'), 'orphan should be flagged')
  assert.ok(unreferenced.includes('leftover.txt'), 'leftover should be flagged')
  assert.ok(!unreferenced.includes('js/app.js'), 'imported js must not be flagged')
  assert.ok(!unreferenced.includes('css/style.css'), 'linked css must not be flagged')
  assert.ok(!unreferenced.includes('assets/logo.png'), 'css url() asset must not be flagged')
})

test('reachability ignores .otzignore-excluded files (no false unreferenced warning)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'otz-'))
  fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, id: 'com.x.y', name: 'y', version: '1.0.0', entrypoint: 'index.html',
  }))
  fs.writeFileSync(path.join(tmp, 'index.html'), '<html dir="rtl" lang="he"></html>')
  fs.writeFileSync(path.join(tmp, 'package.json'), '{}')      // dev-only, excluded
  fs.mkdirSync(path.join(tmp, 'src'))
  fs.writeFileSync(path.join(tmp, 'src', 'main.ts'), 'x')     // bundled into dist, excluded
  fs.writeFileSync(path.join(tmp, '.otzignore'), 'src/\npackage.json\n')
  const report = validateSource({ kind: 'dir', root: tmp }, opts)
  assert.ok(!report.unreferenced.includes('package.json'), 'excluded package.json must not be flagged')
  assert.ok(!report.unreferenced.includes('src/main.ts'), 'excluded src/ contents must not be flagged')
})

test('packaging skips repo metadata (README, .github, dotfiles)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'otz-'))
  fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, id: 'com.x.y', name: 'y', version: '1.0.0', entrypoint: 'index.html',
  }))
  fs.writeFileSync(path.join(tmp, 'index.html'), '<html dir="rtl" lang="he"></html>')
  fs.writeFileSync(path.join(tmp, 'README.md'), '# docs')
  fs.writeFileSync(path.join(tmp, 'LICENSE'), 'MIT')
  fs.writeFileSync(path.join(tmp, '.gitignore'), 'node_modules')
  fs.mkdirSync(path.join(tmp, '.github'))
  fs.writeFileSync(path.join(tmp, '.github', 'workflow.yml'), 'name: x')
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'otz-')), 'p.otzplugin')
  buildOtzplugin(tmp, out)
  const names = [...extractZipFiles(fs.readFileSync(out)).keys()]
  assert.ok(names.includes('manifest.json') && names.includes('index.html'))
  assert.ok(!names.some((n) => /README|LICENSE|\.gitignore|\.github/.test(n)), `metadata leaked: ${names.join(', ')}`)
})

test('.otzignore excludes files, dirs, and globs (with ! re-include)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'otz-'))
  fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, id: 'com.x.y', name: 'y', version: '1.0.0', entrypoint: 'index.html',
  }))
  fs.writeFileSync(path.join(tmp, 'index.html'), '<html dir="rtl" lang="he"></html>')
  fs.writeFileSync(path.join(tmp, 'app.js'), 'x')
  fs.writeFileSync(path.join(tmp, 'app.js.map'), 'x')        // *.map glob
  fs.writeFileSync(path.join(tmp, 'notes.txt'), 'x')         // anchored single file
  fs.mkdirSync(path.join(tmp, 'src'))
  fs.writeFileSync(path.join(tmp, 'src', 'raw.ts'), 'x')     // src/ dir prune
  fs.writeFileSync(path.join(tmp, 'src', 'keep.js'), 'x')    // re-included by !
  fs.writeFileSync(path.join(tmp, '.otzignore'),
    '# build excludes\n*.map\nnotes.txt\nsrc/\n!src/keep.js\n')
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'otz-')), 'p.otzplugin')
  const res = buildOtzplugin(tmp, out)
  const names = [...extractZipFiles(fs.readFileSync(out)).keys()]
  assert.ok(names.includes('manifest.json') && names.includes('index.html') && names.includes('app.js'))
  assert.ok(!names.includes('app.js.map'), 'glob *.map should be excluded')
  assert.ok(!names.includes('notes.txt'), 'notes.txt should be excluded')
  assert.ok(!names.includes('src/raw.ts'), 'src/ contents should be excluded')
  assert.ok(names.includes('src/keep.js'), '!src/keep.js should be re-included')
  assert.ok(!names.includes('.otzignore'), '.otzignore itself should not be packed')
  assert.strictEqual(res.excludedCount, 3, `expected 3 excluded, got ${res.excludedCount}`)
})

test('reachability warns on a local asset the packaging rules dropped', () => {
  const allNames = ['manifest.json', 'index.html', 'app.js']
  const texts = new Map([
    ['manifest.json', '{}'],
    ['index.html', '<html><script src="app.js"></script></html>'],
    ['app.js', "fetch('help.md').then(r => r.text()); fetch('https://x.example/api')"],
  ])
  const manifest = { entrypoint: 'index.html', raw: {} }
  const { missing } = analyzeReachability({ allNames, texts, manifest })
  assert.ok(missing.some((m) => m.includes('help.md')), `expected help.md, got ${missing.join(', ')}`)
  assert.ok(!missing.some((m) => m.includes('x.example')), 'external URLs must not be flagged')
})

test('a bare loopback host is accepted in network.allowlist (as Otzaria accepts it)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'otz-'))
  fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, id: 'com.x.y', name: 'y', version: '1.0.0', entrypoint: 'index.html',
    minAppVersion: '0.9.95', permissions: ['network.access', 'network.localhost'],
    network: { enabled: true, allowlist: ['127.0.0.1', 'localhost', 'https://api.example.com'] },
    contributes: { toolTab: { title: 'y' } },
  }))
  fs.writeFileSync(path.join(tmp, 'index.html'), '<html dir="rtl" lang="he"></html>')
  const report = validateSource({ kind: 'dir', root: tmp }, opts)
  const complaints = [...report.errors, ...report.warnings]
  assert.ok(
    !complaints.some((e) => e.includes('network.allowlist')),
    `loopback host flagged: ${complaints.join(' | ')}`,
  )
})

test('a ! line re-includes a metadata file and a screenshots asset', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'otz-'))
  fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, id: 'com.x.y', name: 'y', version: '1.0.0', entrypoint: 'index.html',
  }))
  fs.writeFileSync(path.join(tmp, 'index.html'), '<html dir="rtl" lang="he"></html>')
  fs.writeFileSync(path.join(tmp, 'help.md'), '# help')
  fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), '# log')
  fs.mkdirSync(path.join(tmp, 'screenshots'))
  fs.writeFileSync(path.join(tmp, 'screenshots', 'logo.png'), 'x')
  fs.writeFileSync(path.join(tmp, 'screenshots', 'store-1.png'), 'x')
  fs.mkdirSync(path.join(tmp, '.well-known'))
  fs.writeFileSync(path.join(tmp, '.well-known', 'keys.json'), '{}')
  fs.writeFileSync(path.join(tmp, '.otzignore'),
    '!help.md\n!screenshots/logo.png\n!.well-known/keys.json\n')
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'otz-')), 'p.otzplugin')
  const res = buildOtzplugin(tmp, out)
  const names = [...extractZipFiles(fs.readFileSync(out)).keys()]
  assert.ok(names.includes('help.md'), '!help.md should override the metadata exclusion')
  assert.ok(names.includes('screenshots/logo.png'), '! should reach into screenshots/')
  assert.ok(names.includes('.well-known/keys.json'), '! should reach into a hidden dir')
  assert.ok(!names.includes('CHANGELOG.md'), 'un-negated .md stays excluded')
  assert.ok(!names.includes('screenshots/store-1.png'), 'un-negated asset stays excluded')
  assert.ok(!names.includes('.otzignore'), '.otzignore itself is never packed')
  assert.ok(res.metadataExcluded.includes('CHANGELOG.md'), 'metadata exclusions are reported')
  assert.ok(res.metadataExcluded.includes('screenshots/store-1.png'))
})

test('zipWriter rejects an entrypoint that would not be packed', () => {
  const mk = (entrypoint, extra) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'otz-'))
    fs.writeFileSync(path.join(tmp, 'manifest.json'), '{}')
    const f = path.join(tmp, entrypoint)
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, 'x')
    if (extra) fs.writeFileSync(path.join(tmp, '.otzignore'), extra)
    return tmp
  }
  const out = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'otz-')), 'p.otzplugin')

  assert.throws(
    () => buildOtzplugin(mk('index.md'), out(), { entrypoint: 'index.md' }),
    /מטא-דאטה/,
    'a .md entrypoint must fail loudly',
  )
  assert.throws(
    () => buildOtzplugin(mk('app/index.html', 'app/\n'), out(), { entrypoint: 'app/index.html' }),
    /\.otzignore/,
    'an .otzignore-excluded entrypoint must fail loudly',
  )
  assert.throws(
    () => buildOtzplugin(mk('bg/worker.html', 'bg/\n'), out(), {
      entrypoint: 'bg/worker.html', backgroundEntrypoint: 'bg/worker.html',
    }),
    /\.otzignore/,
    'an excluded background entrypoint must fail loudly',
  )
  // A `!` line brings the metadata entrypoint back — no throw.
  const okRoot = mk('index.md', '!index.md\n')
  const okOut = out()
  buildOtzplugin(okRoot, okOut, { entrypoint: 'index.md' })
  assert.ok([...extractZipFiles(fs.readFileSync(okOut)).keys()].includes('index.md'))
})

test('publish syncs metadata fields from manifest (admin-equivalent update)', () => {
  const manifest = {
    name: 'New Name', version: '2.0.0', minAppVersion: '0.9.95',
    raw: { author: 'New Author', description: 'short new', stability: 'beta', homepage: 'https://x.example', network: { enabled: true } },
  }
  const current = {
    name: 'Old Name', author: 'Old Author', shortDescription: 'short old', status: 'stable',
    compatibleWith: '0.9.89', homepage: 'https://old.example', requiresNetwork: false,
    description: 'long curated store description', tags: ['a', 'b'],
  }
  const f = resolveUpdateFields({ manifest, current, syncMetadata: true })
  assert.strictEqual(f.name, 'New Name')
  assert.strictEqual(f.author, 'New Author')
  assert.strictEqual(f.shortDescription, 'short new')
  assert.strictEqual(f.status, 'beta')
  assert.strictEqual(f.compatibleWith, '0.9.95')
  assert.strictEqual(f.homepage, 'https://x.example')
  assert.strictEqual(f.requiresNetwork, 'true')
  assert.strictEqual(f.version, '2.0.0')
  // curated fields preserved
  assert.strictEqual(f.description, 'long curated store description')
  assert.strictEqual(f.tags, JSON.stringify(['a', 'b']))
})

test('screenshot content-type is inferred from extension', () => {
  assert.strictEqual(imageContentType('a/b/shot.png'), 'image/png')
  assert.strictEqual(imageContentType('shot.JPG'), 'image/jpeg')
  assert.strictEqual(imageContentType('shot.webp'), 'image/webp')
  assert.strictEqual(imageContentType('shot.bin'), 'application/octet-stream')
})

test('publish preserves store fields when sync-metadata is off', () => {
  const manifest = { name: 'New Name', version: '2.0.0', minAppVersion: '0.9.95', raw: { author: 'New Author' } }
  const current = { name: 'Old Name', author: 'Old Author', status: 'stable', compatibleWith: '0.9.89', description: 'd', shortDescription: 's', tags: [] }
  const f = resolveUpdateFields({ manifest, current, syncMetadata: false })
  assert.strictEqual(f.name, 'Old Name')
  assert.strictEqual(f.author, 'Old Author')
  assert.strictEqual(f.compatibleWith, '0.9.89')
  assert.strictEqual(f.version, '2.0.0') // version always bumped
})

test('publish edit targets the owner route, with the admin route as fallback', () => {
  // /api/admin/* נחסם ב-middleware של האתר לכל מי שאינו מנהל, עוד לפני בדיקת
  // הבעלות — מפתח רגיל חייב לעבור דרך נתיב הבעלים /api/plugins/[id]/edit.
  // מנהל שאינו הבעלים נדחה בנתיב הבעלים ולכן קיים נתיב אדמין כ-fallback.
  const client = new StoreClient('https://otzaria.org')
  assert.strictEqual(client.editUrl('abc123'), 'https://otzaria.org/api/plugins/abc123/edit')
  assert.strictEqual(client.adminEditUrl('abc123'), 'https://otzaria.org/api/admin/plugins/abc123/edit')
})

test('network-mocked scenarios (publish fallback + pr comment)', async () => {
  // כל התרחישים שדורשים מוק גלובלי של fetch מרוכזים בטסט אחד, סדרתית —
  // טסטים אסינכרוניים רצים במקביל, ומוק גלובלי בכמה טסטים נפרדים היה דורס
  // את עצמו.
  const origFetch = global.fetch
  try {
    // מנהל שאינו הבעלים: נתיב הבעלים 403, נתיב האדמין זמין → ממשיכים דרכו.
    const calls = []
    global.fetch = async (url) => {
      calls.push(String(url))
      const isAdminRoute = String(url).includes('/api/admin/')
      return {
        ok: isAdminRoute,
        status: isAdminRoute ? 200 : 403,
        headers: { getSetCookie: () => [] },
        json: async () => ({ version: '1.0.0' }),
      }
    }
    const client = new StoreClient('https://otzaria.org')
    // הגרסה בחנות זהה לגרסת המניפסט → אחרי ה-fallback המוצלח נקבל דילוג נקי,
    // בלי להגיע ל-PUT (שדורש קובץ אמיתי).
    const res = await client.edit({ id: 'abc123', pluginFile: 'x', manifest: { version: '1.0.0' } })
    assert.strictEqual(res.skipped, true)
    assert.ok(calls[0].includes('/api/plugins/abc123/edit'), 'owner route tried first')
    assert.ok(calls[1].includes('/api/admin/plugins/abc123/edit'), 'admin route tried on 403')

    // לא בעלים וגם לא מנהל: שני הנתיבים 403 → שגיאת בעלות.
    global.fetch = async () => ({
      ok: false,
      status: 403,
      headers: { getSetCookie: () => [] },
      json: async () => ({}),
    })
    await assert.rejects(
      new StoreClient('https://otzaria.org').edit({ id: 'abc123', pluginFile: 'x', manifest: { version: '1.0.0' } }),
      /אין בעלות על התוסף/
    )

    // pr comment: תגובה קודמת עם ה-MARKER נמחקת (השנייה, ללא MARKER, נשארת),
    // ואז נוצרת תגובה חדשה.
    const prCalls = []
    global.fetch = async (url, opts) => {
      const method = (opts && opts.method) || 'GET'
      prCalls.push({ url: String(url), method })
      if (String(url).endsWith('/comments?per_page=100')) {
        return {
          ok: true,
          json: async () => [
            { id: 1, body: `${MARKER}\nold summary` },
            { id: 2, body: 'unrelated human comment' },
          ],
        }
      }
      if (method === 'DELETE') return { ok: true, status: 204 }
      if (method === 'POST') return { ok: true, json: async () => ({ id: 3 }) }
      throw new Error(`unexpected request: ${url}`)
    }
    await replaceSummaryComment({
      token: 't', apiBase: 'https://api.github.com/repos/o/r', prNumber: 5, markdown: '| x |', runUrl: '',
    })
    const deleted = prCalls.filter((c) => c.method === 'DELETE').map((c) => c.url)
    assert.deepStrictEqual(deleted, ['https://api.github.com/repos/o/r/issues/comments/1'])
    assert.strictEqual(prCalls.filter((c) => c.method === 'POST').length, 1)

    // pr comment: בלי תגובה קודמת עם MARKER — GET ואז POST בלבד, בלי DELETE.
    const prMethods = []
    global.fetch = async (url, opts) => {
      prMethods.push((opts && opts.method) || 'GET')
      if (String(url).endsWith('/comments?per_page=100')) return { ok: true, json: async () => [] }
      return { ok: true, json: async () => ({ id: 9 }) }
    }
    await replaceSummaryComment({
      token: 't', apiBase: 'https://api.github.com/repos/o/r', prNumber: 5, markdown: '| x |', runUrl: '',
    })
    assert.deepStrictEqual(prMethods, ['GET', 'POST'])

    // pr comment: כשל HTTP מייצר שגיאה קריאה (כולל גוף התשובה).
    global.fetch = async () => ({ ok: false, status: 403, text: async () => 'Resource not accessible' })
    await assert.rejects(
      replaceSummaryComment({
        token: 't', apiBase: 'https://api.github.com/repos/o/r', prNumber: 5, markdown: '| x |', runUrl: '',
      }),
      /HTTP 403.*Resource not accessible/
    )

    // כשל רשת רגעי ("fetch failed" — בלי שום תגובת HTTP) מנוסה שוב ומצליח,
    // ואילו תגובת HTTP שגויה שהתקבלה לא מנוסה שוב.
    const origDelay = retryConfig.baseDelayMs
    retryConfig.baseDelayMs = 1
    try {
      let netCalls = 0
      global.fetch = async () => {
        netCalls++
        if (netCalls < 3) throw new TypeError('fetch failed')
        return { ok: true, status: 200, headers: { getSetCookie: () => [] }, json: async () => ({ version: '1.0.0' }) }
      }
      const retryClient = new StoreClient('https://otzaria.org')
      const retried = await retryClient.edit({ id: 'abc123', pluginFile: 'x', manifest: { version: '1.0.0' } })
      assert.strictEqual(retried.skipped, true)
      assert.strictEqual(netCalls, 3, 'two network failures then success')

      // כשל רשת מתמשך — נזרק אחרי מיצוי הניסיונות, בלי לולאה אינסופית.
      netCalls = 0
      global.fetch = async () => { netCalls++; throw new TypeError('fetch failed') }
      await assert.rejects(
        new StoreClient('https://otzaria.org').edit({ id: 'abc123', pluginFile: 'x', manifest: { version: '1.0.0' } }),
        /fetch failed/
      )
      assert.strictEqual(netCalls, retryConfig.attempts, 'exhausts the configured attempts')

      // תגובת HTTP (גם 5xx) לא מנוסה שוב — מגיעה בקריאה אחת אל הקורא.
      netCalls = 0
      global.fetch = async () => {
        netCalls++
        return { ok: false, status: 502, headers: { getSetCookie: () => [] }, json: async () => ({}) }
      }
      await assert.rejects(
        new StoreClient('https://otzaria.org').resolveId('com.example'),
        /HTTP 502/
      )
      assert.strictEqual(netCalls, 1, 'an HTTP response is never retried')
    } finally {
      retryConfig.baseDelayMs = origDelay
    }

    // צילומי מסך ואישור דיווחים — בודקים מה בדיוק נשלח בגוף ה-multipart.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'otz-shots-'))
    const pluginFile = path.join(tmp, 'p.otzplugin')
    fs.writeFileSync(pluginFile, 'zip')
    const shots = ['a.png', 'b.jpg', 'c.webp'].map((n) => {
      const p = path.join(tmp, n)
      fs.writeFileSync(p, n)
      return p
    })
    const sent = []
    global.fetch = async (url, opts) => {
      const method = (opts && opts.method) || 'GET'
      if (method !== 'GET') sent.push({ url: String(url), method, body: opts.body })
      return {
        ok: true,
        status: 200,
        headers: { getSetCookie: () => [] },
        json: async () => (method === 'GET' ? { version: '1.0.0', tags: [], description: 'תיאור שנערך באתר' } : { plugin: { id: 'new1' } }),
      }
    }

    // עדכון גרסה עם צילומים: כולם נשלחים, לפי הסדר ועם סוג התוכן הנכון.
    await new StoreClient('https://otzaria.org').edit({
      id: 'abc123', pluginFile, manifest: { version: '1.1.0' }, screenshots: shots,
    })
    const editShots = sent[0].body.getAll('screenshots')
    assert.strictEqual(sent[0].method, 'PUT')
    assert.deepStrictEqual(editShots.map((f) => f.name), ['a.png', 'b.jpg', 'c.webp'])
    assert.deepStrictEqual(editShots.map((f) => f.type), ['image/png', 'image/jpeg', 'image/webp'])

    // עדכון בלי צילומים: השדה לא נשלח כלל — הגלריה בחנות לא נוגעת.
    sent.length = 0
    await new StoreClient('https://otzaria.org').edit({ id: 'abc123', pluginFile, manifest: { version: '1.1.0' } })
    assert.deepStrictEqual(sent[0].body.getAll('screenshots'), [])
    // בלי description — התיאור הקיים בחנות נשמר.
    assert.strictEqual(sent[0].body.get('description'), 'תיאור שנערך באתר')
    assert.strictEqual(sent[0].body.get('imageFile'), null)

    // עם description (update-description) — התיאור המלא מוחלף; ועם image — תמונת התוסף נשלחת
    sent.length = 0
    await new StoreClient('https://otzaria.org').edit({
      id: 'abc123', pluginFile, manifest: { version: '1.1.0' }, description: 'שורה 1\nשורה 2', image: shots[0],
    })
    assert.strictEqual(sent[0].body.get('description'), 'שורה 1\nשורה 2')
    assert.strictEqual(sent[0].body.get('imageFile').name, 'a.png')
    assert.strictEqual(sent[0].body.get('imageFile').type, 'image/png')

    sent.length = 0
    await assert.rejects(
      new StoreClient('https://otzaria.org').edit({ id: 'abc123', pluginFile, manifest: { version: '1.1.0' }, description: '  ' }),
      /ריק/
    )
    assert.strictEqual(sent.length, 0)

    // יותר מ-10 צילומים נדחים לפני השליחה.
    sent.length = 0
    await assert.rejects(
      new StoreClient('https://otzaria.org').edit({
        id: 'abc123', pluginFile, manifest: { version: '1.1.0' }, screenshots: Array(MAX_SCREENSHOTS + 1).fill(shots[0]),
      }),
      /יותר מדי צילומי מסך/
    )
    assert.strictEqual(sent.length, 0)

    // יצירת תוסף חדש: בלי reportsConsent — נכשל מיד בהודעה שמפנה לקלט, בלי לשלוח כלום.
    await assert.rejects(
      new StoreClient('https://otzaria.org').upload({ pluginFile, manifest: { version: '1.0.0' }, screenshots: shots }),
      /reports-consent/
    )
    assert.strictEqual(sent.length, 0)

    // עם אישור: נשלח reportsConsent=true יחד עם כל הצילומים.
    const created = await new StoreClient('https://otzaria.org').upload({
      pluginFile, manifest: { version: '1.0.0' }, description: 'שורה 1\nשורה 2',
      screenshots: shots, reportsConsent: true, image: shots[1],
    })
    assert.strictEqual(created.storeId, 'new1')
    assert.ok(sent[0].url.endsWith('/api/plugins/upload'))
    assert.strictEqual(sent[0].body.get('reportsConsent'), 'true')
    assert.strictEqual(sent[0].body.getAll('screenshots').length, 3)
    assert.strictEqual(sent[0].body.get('description'), 'שורה 1\nשורה 2')
    assert.strictEqual(sent[0].body.get('imageFile').name, 'b.jpg')
    assert.strictEqual(sent[0].body.get('imageFile').type, 'image/jpeg')
    fs.rmSync(tmp, { recursive: true, force: true })
  } finally {
    global.fetch = origFetch
  }
})

test('pr comment body embeds the marker and an optional run link', () => {
  assert.ok(buildCommentBody('| a | b |', '').startsWith(MARKER))
  assert.ok(!buildCommentBody('| a | b |', '').includes('הרצה מלאה'))
  assert.ok(buildCommentBody('| a | b |', 'https://x/runs/1').includes('[הרצה מלאה](https://x/runs/1)'))
})

test('parseSpecJson קורא את המפרט המחולל ומשלב methods שאינם מתועדים', () => {
  const parsed = parseSpecJson(JSON.stringify({
    schemaVersion: 1,
    permissions: ['app.info.read', 'library.books.read', 'notes.read', 'notes.write', 'ui.feedback'],
    apiMethods: [
      'app.getInfo', 'app.getTheme', 'library.findBooks', 'notes.list', 'notes.add',
      'notes.update', 'notes.delete', 'ui.showMessage', 'storage.get', 'storage.set',
    ],
    undocumentedApiMethods: ['plugin.listInstalled'],
    methodPermissions: { 'library.findBooks': 'library.books.read' },
    methodMinVersions: { 'app.getInfo': '0.9.89', 'library.findBooks': '0.9.89' },
    events: ['theme.changed'],
    settings: { policy: 'blocklist', blockedSubstrings: ['path'], blockedPrefixes: [], blockedKeys: ['key-tabs'] },
    manifest: { stability: ['stable'] },
    versions: { whenCondition: '0.9.97' },
  }))
  assert.strictEqual(parsed.source, 'remote')
  assert.ok(parsed.apiMethods.has('app.getInfo'))
  // methods שאינם מתועדים נכללים כדי שלא יסומנו כ"לא מוכרים"
  assert.ok(parsed.apiMethods.has('plugin.listInstalled'))
  assert.ok(parsed.permissions.has('library.books.read'))
  assert.ok(parsed.events.has('theme.changed'))
  assert.strictEqual(parsed.methodMinVersions.get('app.getInfo'), '0.9.89')
  assert.strictEqual(parsed.methodPermissions.get('library.findBooks'), 'library.books.read')
})

test('parseSpecJson דוחה מפרט קטוע, סכימה לא נתמכת, ושדה חסר', () => {
  const valid = {
    schemaVersion: 1,
    permissions: ['a.b', 'a.c', 'a.d', 'a.e', 'a.f'],
    apiMethods: Array.from({ length: 10 }, (_, i) => `n.m${i}`),
    undocumentedApiMethods: [],
    methodPermissions: {},
    methodMinVersions: {},
    events: [],
    settings: { policy: 'blocklist', blockedSubstrings: [], blockedPrefixes: [], blockedKeys: [] },
    manifest: { stability: ['stable'] },
    versions: { whenCondition: '0.9.97' },
  }
  assert.ok(parseSpecJson(JSON.stringify(valid)))
  assert.throws(() => parseSpecJson(JSON.stringify({ ...valid, schemaVersion: 99 })), /schemaVersion/)
  assert.throws(() => parseSpecJson(JSON.stringify({ ...valid, apiMethods: ['a.b'] })), /malformed/)
  const noEvents = { ...valid }
  delete noEvents.events
  assert.throws(() => parseSpecJson(JSON.stringify(noEvents)), /events/)
  assert.throws(() => parseSpecJson('not json'), /./)
})

test('העותק המצורף src/spec.json הוא מפרט תקף, והרצפה נגזרת ממנו', () => {
  const parsed = parseSpecJson(vendoredSpec)
  const floor = buildFallbackSpec()
  assert.strictEqual(floor.source, 'vendored')
  for (const method of parsed.apiMethods) {
    if (vendoredSpec.undocumentedApiMethods.includes(method)) continue
    assert.ok(floor.apiMethods.has(method), `method חסר ברצפה: ${method}`)
  }
  for (const permission of parsed.permissions) {
    assert.ok(floor.permissions.has(permission), `הרשאה חסרה ברצפה: ${permission}`)
  }
  // כל method מתועד נושא גרסת מינימום — אחרת אכיפת הגרסאות נעלמת בשקט
  for (const method of vendoredSpec.apiMethods) {
    assert.ok(floor.methodMinVersions.has(method), `גרסה חסרה: ${method}`)
  }
})

test('mergeWithFallback: המסמך מוסיף מיפויים אך אינו דורס את המפה המובנית', () => {
  const merged = mergeWithFallback({
    permissions: new Set(['library.books.read']),
    apiMethods: new Set(['plugin.openOther']),
    methodMinVersions: new Map(),
    methodPermissions: new Map([
      ['plugin.openOther', 'plugin.open_other'],
      // ענף dev יכול לפגר אחרי האפליקציה: כאן ההרשאה עוד לא פוצלה
      ['ui.pickFolder', 'ui.feedback'],
    ]),
    events: new Set(),
    source: 'remote',
  })
  assert.strictEqual(merged.methodPermissions.get('plugin.openOther'), 'plugin.open_other')
  // רשומה ותיקה שאינה במסמך שנמסר — נשמרת מהרצפה המובנית
  assert.strictEqual(merged.methodPermissions.get('app.openUrl'), 'app.open_url')
  // מסמך מפגר אינו מחזיר את האזהרה להרשאה הישנה
  assert.strictEqual(merged.methodPermissions.get('ui.pickFolder'), 'fs.folder_access')
})

function versionFixtureZip({ minAppVersion, method, permission }) {
  const buf = makeStoredZip({
    'manifest.json': JSON.stringify({
      schemaVersion: 1, id: 'com.example.ver', name: 'ver', version: '1.0.0',
      minAppVersion, entrypoint: 'index.js', permissions: [permission],
    }),
    'index.js': `Otzaria.call('${method}', {})`,
  })
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'otz-')), 'p.otzplugin')
  fs.writeFileSync(tmp, buf)
  return tmp
}

test('blocking error when a plugin uses an API newer than its minAppVersion', () => {
  const tmp = versionFixtureZip({
    minAppVersion: '0.9.89', method: 'shortcut.create', permission: 'ui.create_shortcut',
  })
  const r = validateSource({ kind: 'zip', file: tmp }, opts)
  assert.ok(
    r.errors.some((e) => e.includes('shortcut.create') && e.includes('0.9.94') && e.includes('0.9.89')),
    'expected version error, got: ' + r.errors.join(' | ')
  )
})

test('no version error when minAppVersion is high enough', () => {
  const tmp = versionFixtureZip({
    minAppVersion: '0.9.94', method: 'shortcut.create', permission: 'ui.create_shortcut',
  })
  const r = validateSource({ kind: 'zip', file: tmp }, opts)
  assert.deepStrictEqual(r.errors, [], r.errors.join(' | '))
})

function warningsForZip(files) {
  const buf = makeStoredZip(files)
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'otz-')), 'p.otzplugin')
  fs.writeFileSync(tmp, buf)
  return validateSource({ kind: 'zip', file: tmp }, opts)
}

test('lifecycle events (suspended/resumed/page_opened) are known — no unknown-event warning', () => {
  const r = warningsForZip({
    'manifest.json': JSON.stringify({
      schemaVersion: 1, id: 'com.example.lc', name: 'lc', version: '1.0.0',
      minAppVersion: '0.9.96', entrypoint: 'index.js', permissions: [],
    }),
    'index.js': [
      "Otzaria.on('plugin.suspended', () => {})",
      "Otzaria.on('plugin.resumed', () => {})",
      "Otzaria.on('plugin.page_opened', () => {})",
    ].join('\n'),
  })
  assert.deepStrictEqual(r.errors, [], r.errors.join(' | '))
  assert.ok(
    !r.warnings.some((w) => w.includes('רישום ל-event לא מוכר')),
    'unexpected unknown-event warning: ' + r.warnings.join(' | ')
  )
})

test('network.localhost satisfies network.fetchStream permission cross-check', () => {
  const files = (permissions) => ({
    'manifest.json': JSON.stringify({
      schemaVersion: 1, id: 'com.example.net', name: 'net', version: '1.0.0',
      minAppVersion: '0.9.97', entrypoint: 'index.js', permissions,
      network: { allowlist: ['127.0.0.1'] },
    }),
    'index.js': "Otzaria.call('network.fetchStream', { url: 'http://127.0.0.1:1234' })",
  })
  const withLocalhost = warningsForZip(files(['network.localhost']))
  assert.ok(
    !withLocalhost.warnings.some((w) => w.includes('network.access')),
    'network.localhost must satisfy the check: ' + withLocalhost.warnings.join(' | ')
  )
  const withoutAny = warningsForZip(files([]))
  assert.ok(
    withoutAny.warnings.some((w) => w.includes('network.fetchStream') && w.includes('network.access')),
    'missing-permission warning expected: ' + withoutAny.warnings.join(' | ')
  )
})

// ---- network.access (internet) vs network.localhost (local) ----------------

function networkReport(minAppVersion, permissions, allowlist, enabled = true) {
  return warningsForZip({
    'manifest.json': JSON.stringify({
      schemaVersion: 1, id: 'com.example.net2', name: 'net2', version: '1.0.0',
      minAppVersion, entrypoint: 'index.js', permissions,
      network: { enabled, allowlist },
    }),
    'index.js': '// no api usage',
  })
}

test('isLoopbackHost: 127.0.0.0-127.0.0.255, localhost and ::1 only', () => {
  const { isLoopbackHost } = require('../src/index.js')
  for (const host of ['localhost', 'LOCALHOST', '::1', '127.0.0.0', '127.0.0.1', '127.0.0.9', '127.0.0.255']) {
    assert.ok(isLoopbackHost(host), host)
  }
  for (const host of [
    '127.0.1.1', '127.10.10.1', '127.1', '127.0.0.01', '127.0.0.256', '127.0.0', '127.0.0.1.evil.com',
    'localhost.', '0.0.0.0', '172.0.0.1', '192.168.1.1', '::ffff:127.0.0.1', 'example.com', '',
  ]) {
    assert.ok(!isLoopbackHost(host), host)
  }
})

test('network: from minAppVersion 0.9.98.1 a local entry needs network.localhost (error)', () => {
  const r = networkReport('0.9.98.1', ['network.access'], ['127.0.0.9'])
  assert.ok(r.errors.some((e) => e.includes('network.localhost') && e.includes('127.0.0.9')), r.errors.join(' | '))
})

test('network: from minAppVersion 0.9.98.1 an internet entry needs network.access (error)', () => {
  const r = networkReport('0.9.98.1', ['network.localhost'], ['https://api.example.com'])
  assert.ok(r.errors.some((e) => e.includes('"network.access"') && e.includes('api.example.com')), r.errors.join(' | '))
})

test('network: both permissions with both kinds of entries are clean from 0.9.98.1', () => {
  const r = networkReport('0.9.98.1', ['network.access', 'network.localhost'], ['127.0.0.1', 'http://127.0.0.9:36900', 'https://api.example.com'])
  assert.deepStrictEqual(r.errors, [], r.errors.join(' | '))
  assert.ok(!r.warnings.some((w) => w.includes('network.allowlist')), r.warnings.join(' | '))
})

test('network: below 0.9.98.1 the same mismatch is a warning, never an error', () => {
  const local = networkReport('0.9.98', ['network.access'], ['127.0.0.9'])
  assert.deepStrictEqual(local.errors, [], local.errors.join(' | '))
  assert.ok(local.warnings.some((w) => w.includes('network.localhost') && w.includes('0.9.98.1')), local.warnings.join(' | '))
  const remote = networkReport('0.9.98', ['network.localhost'], ['https://api.example.com'])
  assert.deepStrictEqual(remote.errors, [], remote.errors.join(' | '))
  assert.ok(remote.warnings.some((w) => w.includes('"network.access"')), remote.warnings.join(' | '))
})

test('network: a host that only starts with localhost/127 is internet, not "local-looking"', () => {
  const r = networkReport('0.9.99', ['network.localhost'], ['https://localhost.example.com', 'https://127.0.0.1.nip.io'])
  assert.strictEqual(r.errors.length, 1, r.errors.join(' | '))
  assert.ok(r.errors[0].includes('localhost.example.com') && r.errors[0].includes('127.0.0.1.nip.io'))
  assert.ok(!r.warnings.some((w) => w.includes('אינה מזוהה כמקומית')), r.warnings.join(' | '))
})

test('network: non-canonical local spellings get their own warning and are not counted as internet', () => {
  const r = networkReport('0.9.99', ['network.localhost'], ['http://127.1:11434', 'http://127.10.10.1:80', 'http://localhost.:1234'])
  assert.deepStrictEqual(r.errors, [], r.errors.join(' | '))
  assert.strictEqual(r.warnings.filter((w) => w.includes('אינה מזוהה כמקומית')).length, 3, r.warnings.join(' | '))
})

test('network: userinfo cannot disguise an internet host as local', () => {
  const r = networkReport('0.9.99', ['network.localhost'], ['http://127.0.0.1@evil.example.com'])
  assert.ok(r.errors.some((e) => e.includes('"network.access"')), r.errors.join(' | '))
})

test('network: no permission errors when network.enabled is off', () => {
  const r = networkReport('0.9.99', ['network.access'], ['127.0.0.9'], false)
  assert.deepStrictEqual(r.errors, [], r.errors.join(' | '))
})

test('version comparison includes every hotfix component and rejects malformed components', () => {
  const { compareCoreVersions } = require('../src/index')
  assert.strictEqual(compareCoreVersions('0.9.98.1', '0.9.98'), 1)
  assert.strictEqual(compareCoreVersions('0.9.98', '0.9.98.1'), -1)
  assert.strictEqual(compareCoreVersions('0.9.98.0', '0.9.98'), 0)
  assert.strictEqual(compareCoreVersions('0.9.98.1.1', '0.9.98.1'), 1)
  assert.strictEqual(compareCoreVersions('0.9.98.1-rc.1+42', '0.9.98.1'), 0)
  assert.strictEqual(compareCoreVersions('0.10.0', '0.9.98.1'), 1)
  for (const value of ['0.9..98', '0.9.98.', '0.9.1e2', '0.9.NaN']) {
    assert.throws(() => compareCoreVersions(value, '0.9.98.1'), /פורמט גרסה לא חוקי/)
  }
})

test('app-version minimum and maximum checks enforce hotfix boundaries', () => {
  const base = { id: 'com.example.version', name: 'version', version: '1.0.0', entrypoint: 'index.js' }
  const validate = (range, appVersion) => validateManifestFields({
    manifest: buildManifest({ ...base, ...range }), validPermissions: spec.permissions,
    appVersion, skipAppVersionValidation: false, rules: ['appVersionRange'],
  })
  assert.strictEqual(validate({ minAppVersion: '0.9.98.1' }, '0.9.98').length, 1)
  assert.strictEqual(validate({ maxAppVersion: '0.9.98' }, '0.9.98.1').length, 1)
  assert.deepStrictEqual(validate({ minAppVersion: '0.9.98.1', maxAppVersion: '0.9.98.1' }, '0.9.98.1+42'), [])
})

test('network: strict permission boundary includes hotfix suffixes and later versions', () => {
  const { STRICT_NETWORK_PERMISSIONS_VERSION } = require('../src/index')
  assert.strictEqual(STRICT_NETWORK_PERMISSIONS_VERSION, '0.9.98.1')
  for (const version of ['0.9.98.1', '0.9.98.1+99801', '0.9.98.1-rc.1', '0.9.99', '0.10.0']) {
    const r = networkReport(version, ['network.access'], ['localhost'])
    assert.strictEqual(r.errors.length, 1, version + ': ' + r.errors.join(' | '))
  }
  for (const version of ['0.9.98', '0.9.98.0', '0.9.98+42']) {
    const r = networkReport(version, ['network.access'], ['localhost'])
    assert.deepStrictEqual(r.errors, [], version + ': ' + r.errors.join(' | '))
    assert.strictEqual(r.warnings.filter((w) => w.includes('network.localhost')).length, 1)
  }
})

test('network: canonical local URLs preserve case, IPv6 and unreserved-escape semantics', () => {
  const r = networkReport('0.9.98.1', ['network.localhost'], [
    'HTTP://LOCALHOST:8080', 'http://[::1]:8080', 'http://%6cocalhost:8080',
    ' http://127.0.0.9:8080/path ', 'http://user:password@localhost:8080',
  ])
  assert.deepStrictEqual(r.errors, [], r.errors.join(' | '))
  assert.ok(!r.warnings.some((w) => w.includes('network.allowlist')), r.warnings.join(' | '))
})

test('network: IPv6 spelling is not compressed before permission classification', () => {
  const r = networkReport('0.9.98.1', ['network.localhost'], [
    'http://[0:0:0:0:0:0:0:1]:8080', 'http://[2001:db8::1]:8080',
  ])
  assert.strictEqual(r.errors.length, 1, r.errors.join(' | '))
  assert.ok(r.errors[0].includes('0:0:0:0:0:0:0:1') && r.errors[0].includes('2001:db8::1'))
  assert.ok(r.errors[0].includes('"network.access"'))
})

test('network: malformed authority does not invent a local or remote host', () => {
  const r = networkReport('0.9.98.1', [], [
    'http://example.com:not-a-port', 'http://[localhost]:8080',
    'http://[::1]suffix:8080', 'http://::1', 'http://', 'http:///path',
  ])
  // Dart Uri.tryParse yields no host for these values, so it reports no
  // permission mismatch. Syntax advisories and enforcement are separate.
  assert.deepStrictEqual(r.errors, [], r.errors.join(' | '))
})

test('public validateNetwork reuses the Action rule without code scanning', () => {
  const { validateNetwork, LOOPBACK_HOSTS, isLoopbackHost } = require('../src/index')
  const manifest = buildManifest({
    id: 'com.example.public', name: 'public', version: '1.0.0', entrypoint: 'index.js',
    minAppVersion: '0.9.98.1', permissions: ['network.access'],
    network: { enabled: true, allowlist: ['localhost'] },
  })
  const errors = []
  const warnings = []
  validateNetwork({ manifest, declared: new Set(manifest.permissions), errors, warnings })
  assert.strictEqual(errors.length, 1)
  assert.ok(errors[0].includes('network.localhost'))
  assert.deepStrictEqual(warnings, [])
  assert.deepStrictEqual([...LOOPBACK_HOSTS], ['localhost', '127.0.0.1', '::1'])
  assert.ok(isLoopbackHost('127.0.0.9'))
})

test('ui.pickFolder without fs.folder_access emits a missing-permission warning', () => {
  const files = (permissions, minAppVersion = '0.9.96') => ({
    'manifest.json': JSON.stringify({
      schemaVersion: 1, id: 'com.example.pf', name: 'pf', version: '1.0.0',
      minAppVersion, entrypoint: 'index.js', permissions,
    }),
    'index.js': "Otzaria.call('ui.pickFolder', {})",
  })
  const missing = warningsForZip(files([]))
  assert.ok(
    missing.warnings.some((w) => w.includes('ui.pickFolder') && w.includes('fs.folder_access')),
    'missing-permission warning expected: ' + missing.warnings.join(' | ')
  )
  // הצהרה ותיקה על ui.feedback עדיין מכסה את pickFolder (alias)
  const legacy = warningsForZip(files(['ui.feedback']))
  assert.ok(
    !legacy.warnings.some((w) => w.includes('ui.pickFolder')),
    'unexpected warning: ' + legacy.warnings.join(' | ')
  )
  const explicit = warningsForZip(files(['fs.folder_access'], '0.9.97'))
  assert.deepStrictEqual(explicit.errors, [], explicit.errors.join(' | '))
  assert.ok(
    !explicit.warnings.some((w) => w.includes('ui.pickFolder')),
    'unexpected warning: ' + explicit.warnings.join(' | ')
  )
})

test('baseline APIs need no declaration; declaring one warns (deprecation)', () => {
  const files = (permissions) => ({
    'manifest.json': JSON.stringify({
      schemaVersion: 1, id: 'com.example.base', name: 'base', version: '1.0.0',
      minAppVersion: '0.9.96', entrypoint: 'index.js', permissions,
    }),
    'index.js': [
      "Otzaria.call('storage.get', {})",
      "Otzaria.call('ui.showMessage', {})",
      "Otzaria.call('app.getInfo', {})",
      "Otzaria.call('notifications.showInApp', {})",
      "Otzaria.on('theme.changed', () => {})",
    ].join('\n'),
  })
  const undeclared = warningsForZip(files([]))
  assert.ok(
    !undeclared.warnings.some((w) => w.includes('אך לא ביקש')),
    'baseline APIs must not warn: ' + undeclared.warnings.join(' | ')
  )
  assert.ok(
    !undeclared.warnings.some((w) => w.includes('theme.changed')),
    'baseline event must not warn: ' + undeclared.warnings.join(' | ')
  )
  const declared = warningsForZip(files(['plugin.storage.read', 'ui.feedback']))
  assert.ok(
    declared.warnings.some((w) => w.includes('plugin.storage.read') && w.includes('ניתנת כיום אוטומטית')),
    'deprecation warning expected: ' + declared.warnings.join(' | ')
  )
})

test('declaring fs.folder_access requires minAppVersion 0.9.97', () => {
  const files = (minAppVersion) => ({
    'manifest.json': JSON.stringify({
      schemaVersion: 1, id: 'com.example.fa', name: 'fa', version: '1.0.0',
      minAppVersion, entrypoint: 'index.js', permissions: ['fs.folder_access'],
    }),
    'index.js': "Otzaria.call('ui.pickFolder', {})",
  })
  const tooOld = warningsForZip(files('0.9.94'))
  assert.ok(
    tooOld.errors.some((e) => e.includes('fs.folder_access') && e.includes('0.9.97')),
    'blocking version error expected: ' + tooOld.errors.join(' | ')
  )
  const ok = warningsForZip(files('0.9.97'))
  assert.deepStrictEqual(ok.errors, [], ok.errors.join(' | '))
})

// ---- contributes.startup `when` ---------------------------------------------

// תוסף מינימלי עם contributes.startup — ללא when כלל אין מה לבדוק, ולכן כל
// הבדיקות שלהלן נבדלות רק בסעיף startup ובגרסת המינימום.
function whenPlugin(startup, minAppVersion = '0.9.97') {
  return warningsForZip({
    'manifest.json': JSON.stringify({
      schemaVersion: 1, id: 'com.example.when', name: 'when', version: '1.0.0',
      minAppVersion, entrypoint: 'index.js', permissions: [],
      contributes: { startup },
    }),
    'index.js': '// no api usage',
  })
}

const toolbarWhen = (when) => ({ toolbarItems: [{ id: 'a', label: 'כלי', when }] })

test('when תקין על תרומות ועל activationEvents עובר בלי שגיאות', () => {
  const r = whenPlugin({
    toolbarItems: [{
      id: 'a', label: 'כלי',
      when: { all: [
        { setting: { key: 'key-dark-mode', equals: true } },
        { not: { storage: { key: 'hidden', exists: true } } },
        { any: [
          { setting: { key: 'key-font-size', notEquals: 25 } },
          { storage: { key: 'mode', equals: 'full' } },
        ] },
      ] },
    }],
    contextMenuItems: [{ id: 'b', label: 'פריט', when: { storage: { key: 'x', equals: null } } }],
    searchDialogItems: [{ id: 'c', label: 'חיפוש', when: { setting: { key: 'key-settings-language', equals: 'he' } } }],
    activationEvents: [
      'app.startup',
      { topic: 'reader.sectionContentChanged', when: { storage: { key: 'autoSync', equals: true } } },
    ],
  })
  assert.deepStrictEqual(r.errors, [], r.errors.join(' | '))
})

test('עלה עם שני אופרטורים נפסל', () => {
  const r = whenPlugin(toolbarWhen({ setting: { key: 'key-dark-mode', equals: true, exists: true } }))
  assert.ok(
    r.errors.some((e) => e.includes('toolbarItems') && e.includes('exactly one operator')),
    'expected leaf-operator error: ' + r.errors.join(' | ')
  )
})

test('צומת עם קומבינטור ועלה יחד נפסל (מפתח יחיד לכל צומת)', () => {
  const r = whenPlugin(toolbarWhen({
    setting: { key: 'key-dark-mode', equals: true },
    any: [{ storage: { key: 'x', exists: true } }],
  }))
  assert.ok(
    r.errors.some((e) => e.includes('exactly one of setting, storage, all, any, not')),
    'expected single-key error: ' + r.errors.join(' | ')
  )
})

test('when עמוק מ-5 רמות נפסל', () => {
  let when = { setting: { key: 'key-dark-mode', equals: true } }
  for (let i = 0; i < 5; i++) when = { not: when }
  const r = whenPlugin(toolbarWhen(when))
  assert.ok(
    r.errors.some((e) => e.includes('nested too deeply')),
    'expected depth error: ' + r.errors.join(' | ')
  )
})

test('when עם יותר מ-20 עלים נפסל', () => {
  const leaves = (n) => Array.from({ length: n }, (_, i) => ({ storage: { key: `k${i}`, exists: true } }))
  const r = whenPlugin(toolbarWhen({ all: [{ all: leaves(11) }, { all: leaves(11) }] }))
  assert.ok(
    r.errors.some((e) => e.includes('too many conditions')),
    'expected leaf-count error: ' + r.errors.join(' | ')
  )
})

test('key ריק או ארוך מ-128 תווים נפסל', () => {
  const empty = whenPlugin(toolbarWhen({ storage: { key: '', exists: true } }))
  assert.ok(
    empty.errors.some((e) => e.includes('non-empty string of up to 128')),
    'expected empty-key error: ' + empty.errors.join(' | ')
  )
  const long = whenPlugin(toolbarWhen({ storage: { key: 'k'.repeat(129), exists: true } }))
  assert.ok(
    long.errors.some((e) => e.includes('non-empty string of up to 128')),
    'expected long-key error: ' + long.errors.join(' | ')
  )
})

test('עלה setting על מפתח שאינו זמין לתוספים נפסל', () => {
  // מדיניות blocklist: מפתח שאינו חסום עובר — גם אם אינו מוכר לוולידטור
  const unknown = whenPlugin(toolbarWhen({ setting: { key: 'key-no-such-setting', equals: 1 } }))
  assert.deepStrictEqual(unknown.errors, [], unknown.errors.join(' | '))
  const secret = whenPlugin(toolbarWhen({ setting: { key: 'key-some-secret', equals: 1 } }))
  assert.ok(
    secret.errors.some((e) => e.includes('שאינה זמינה לתוספים') && e.includes('key-some-secret')),
    'expected blocked-substring error: ' + secret.errors.join(' | ')
  )
  // מפתח חסום לקריאה — מוערך כ-false בזמן ריצה, ולכן נפסל כבר כאן
  const blocked = whenPlugin(toolbarWhen({ setting: { key: 'key-library-path', exists: true } }))
  assert.ok(
    blocked.errors.some((e) => e.includes('key-library-path')),
    'expected blocklist error: ' + blocked.errors.join(' | ')
  )
  // אותו מפתח כ-storage הוא מרחב התוסף עצמו — מותר
  const asStorage = whenPlugin(toolbarWhen({ storage: { key: 'key-library-path', exists: true } }))
  assert.deepStrictEqual(asStorage.errors, [], asStorage.errors.join(' | '))
})

test('activationEvents: שדה לא מוכר ("wen") נפסל במקום להתעלם בשקט', () => {
  const r = whenPlugin({
    activationEvents: [{ topic: 'app.startup', wen: { storage: { key: 'x', exists: true } } }],
  })
  assert.ok(
    r.errors.some((e) => e.includes('שדה לא מוכר') && e.includes('wen')),
    'expected unknown-field error: ' + r.errors.join(' | ')
  )
})

test('when דורש minAppVersion 0.9.97', () => {
  const tooOld = whenPlugin(toolbarWhen({ setting: { key: 'key-dark-mode', equals: true } }), '0.9.96')
  assert.ok(
    tooOld.errors.some((e) => e.includes('תנאי when') && e.includes('0.9.97') && e.includes('0.9.96')),
    'expected version error: ' + tooOld.errors.join(' | ')
  )
})

test('contributes.startup בלי when אינו נוגע בתוסף קיים', () => {
  const r = whenPlugin({
    toolbarItems: [{ id: 'a', label: 'כלי' }],
    activationEvents: ['app.startup', 'reader.sectionContentChanged'],
    keepAlive: true,
  }, '0.9.96')
  assert.deepStrictEqual(r.errors, [], r.errors.join(' | '))
})

test('מדיניות ההגדרות היא blocklist הנגזרת מהמפרט', () => {
  // מה שאינו חסום — קריא, גם מפתח שהוולידטור לא מכיר
  assert.ok(!isBlockedSettingKey('key-dark-mode'))
  assert.ok(!isBlockedSettingKey('key-brand-new-setting'))
  // חלק-מפתח חסום תופס גם הגדרה שלא נרשמה מעולם
  assert.ok(isBlockedSettingKey('key-library-path'))
  assert.ok(isBlockedSettingKey('key-some-new-secret'))
  assert.ok(isBlockedSettingKey('key-google-calendar-anything'))
  assert.ok(isBlockedSettingKey('sz:progress'))
  assert.ok(isBlockedSettingKey(''))
  assert.ok(isBlockedSettingKey('  KEY-TABS  '), 'נירמול רווחים/רישיות חסר')
  // כל מה שהמפרט מסמן כחסום — אכן חסום
  for (const key of vendoredSpec.settings.blockedKeys) {
    assert.ok(isBlockedSettingKey(key), `מפתח חסום דלף: ${key}`)
  }
})

// ---- Public package API ------------------------------------------------------
// החנות (Otzaria_Website) צורכת את החבילה דרך src/index.js. הבדיקות כאן הן
// חוזה: שבירתן שוברת את החנות בבנייה הבאה, כי היא מרעננת את #v1 בכל בנייה.

test('src/index.js הוא API טהור ואינו מריץ את ה-Action', () => {
  const api = require('../src/index')
  for (const name of [
    'SPEC', 'getApiSpec', 'parseSpecJson', 'buildFallbackSpec', 'mergeWithFallback',
    'buildManifest', 'validateManifestFields', 'MANIFEST_RULES', 'ALL_MANIFEST_RULES',
    'compareCoreVersions', 'validateWhenConditions', 'validateStartupWhenConditions',
    'analyzeApiUsage', 'runExtendedValidation', 'validateNetwork', 'validateToolTabFlags', 'checkDesignCompliance',
    'isCodeLikeFile', 'isStyleLikeFile', 'analyzeReachability', 'validateSource',
    'extractZipFiles', 'isBlockedSettingKey',
  ]) {
    assert.ok(api[name] !== undefined, `חסר בייצוא הציבורי: ${name}`)
  }
  assert.equal(api.SPEC.schemaVersion, 1)
  // המפרט נוסע בתוך החבילה — src/spec.json תחת files
  assert.ok(require('../package.json').files.includes('src'))
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'src', 'spec.json')))
})

test('buildManifest lenient: שדה חסר אינו זורק ומסומן ב-declared', () => {
  const { buildManifest } = require('../src/manifestValidator')
  assert.throws(() => buildManifest({ id: 'a' }))
  const lenient = buildManifest({ id: 'a' }, { lenient: true })
  assert.equal(lenient.name, '')
  assert.equal(lenient.declared.name, false)
  assert.equal(lenient.toolTabTitle, '')
  // כלל הכותרת מדלג על מניפסט בלי name — כך החנות לא מדווחת על שדה שלא נכתב
  assert.deepEqual(
    validateManifestFields({ manifest: lenient, validPermissions: spec.permissions, rules: ['toolTabTitle'] }),
    []
  )
})

test('validateManifestFields עם תת-קבוצת כללים מריץ אותם בלבד', () => {
  const manifest = buildManifest({
    id: 'BAD ID', name: 'ש', version: 'not-semver', entrypoint: 'index.html',
    stability: 'nope',
  })
  const all = validateManifestFields({ manifest, validPermissions: spec.permissions })
  assert.ok(all.length >= 3)
  const subset = validateManifestFields({
    manifest, validPermissions: spec.permissions, rules: ['name', 'description'],
  })
  assert.deepEqual(subset, [])
  assert.throws(() => validateManifestFields({
    manifest, validPermissions: spec.permissions, rules: ['noSuchRule'],
  }), /unknown manifest rule/)
})

test('הצהרה על קריאת API ב-permissions מקבלת הודעה לפי סוג הקריאה', () => {
  const base = { id: 'com.test.perms', name: 'ok', version: '1.0.0', entrypoint: 'index.html' }
  const run = (perm) => validateManifestFields({
    manifest: buildManifest({ ...base, permissions: [perm] }),
    validPermissions: spec.permissions,
    methodPermissions: spec.methodPermissions,
    apiMethods: spec.apiMethods,
    rules: ['permissions'],
  })

  assert.deepEqual(run('feedback.report'), [
    '"feedback.report" היא קריאת API ולא שם של הרשאה, והיא אינה דורשת הרשאה ' +
      'במניפסט. הסירו אותה מ-permissions — הקריאה עצמה תמשיך לעבוד',
  ])
  assert.ok(run('network.download')[0].includes('האם התכוונת ל-"network.access"?'))
  assert.ok(run('made.up.permission')[0].includes('הרשאה לא חוקית שנדרשת על ידי התוסף'))
})

test('analyzeApiUsage מחזיר ממצאים מקובצים ובלי חומרה, וקורא Buffer', () => {
  const { analyzeApiUsage } = require('../src/extendedValidator')
  const manifest = buildManifest({
    id: 'x.y', name: 'בדיקה', version: '1.0.0', entrypoint: 'index.html',
    minAppVersion: '0.9.97', permissions: ['app.info.read'],
  })
  const files = new Map([
    ['main.js', Buffer.from("Otzaria.call('notes.add', {})\nOtzaria.call('no.suchApi', {})", 'utf8')],
  ])
  const usage = analyzeApiUsage({ manifest, files, spec })
  assert.deepEqual(usage.unknownMethods.map((f) => f.method), ['no.suchApi'])
  assert.deepEqual(usage.missingPermissions.map((f) => f.permission), ['notes.write'])
  // הרשאת בסיס מוצהרת היא דלי נפרד — החנות ממפה אותו ל-advisory, ה-Action לאזהרה
  assert.deepEqual(usage.baselinePermissions.map((f) => f.permission), ['app.info.read'])
  assert.deepEqual(usage.permissionVersionErrors, [])
  assert.deepEqual(usage.methodVersionErrors, [])
})

test('checkDesignCompliance קורא גם Buffer וגם מחרוזת', () => {
  const html = '<!doctype html><html dir="rtl" lang="he"><style>a{color:var(--color-text)}</style></html>'
  const fromText = checkDesignCompliance(new Map([['a.html', html]]))
  const fromBuffer = checkDesignCompliance(new Map([['a.html', Buffer.from(html, 'utf8')]]))
  assert.deepEqual(fromBuffer, fromText)
  assert.equal(fromText.compliant, true)
})

// ---- contributes.toolTab.allowMultipleInstances ------------------------------

function multiInstancePlugin(overrides = {}) {
  return warningsForZip({
    'manifest.json': JSON.stringify({
      schemaVersion: 1, id: 'com.example.multi', name: 'multi', version: '1.0.0',
      minAppVersion: '0.9.99', entrypoint: 'index.html', permissions: [],
      contributes: { toolTab: { title: 'multi', allowMultipleInstances: true } },
      ...overrides,
    }),
    'index.html': '<html dir="rtl" lang="he"></html>',
  }).errors.filter((e) => e.includes('allowMultipleInstances'))
}

test('allowMultipleInstances: minAppVersion נמוך מ-0.9.99 נחסם, כמו בהתקנה באוצריא', () => {
  assert.equal(multiInstancePlugin({ minAppVersion: '0.9.98.3' }).length, 1)
  assert.deepStrictEqual(multiInstancePlugin(), [])
})

test('allowMultipleInstances: ערך שאינו bool נחסם, false מותר בכל גרסה', () => {
  const withFlag = (value) => multiInstancePlugin({
    minAppVersion: '0.9.98',
    contributes: { toolTab: { title: 'multi', allowMultipleInstances: value } },
  })
  for (const value of ['yes', 'false', 0, 1, [], {}]) {
    assert.equal(withFlag(value).length, 1, JSON.stringify(value))
  }
  for (const value of [false, null, undefined]) {
    assert.deepStrictEqual(withFlag(value), [], JSON.stringify(value))
  }
})

test('allowMultipleInstances: core-version boundary includes hotfixes and defaults', () => {
  for (const minAppVersion of [undefined, '0.9.98.999']) {
    assert.equal(multiInstancePlugin({ minAppVersion }).length, 1)
  }
  for (const minAppVersion of ['0.9.99.0', '0.9.99-rc.1+42', '0.9.99.1', '0.10.0']) {
    assert.deepStrictEqual(multiInstancePlugin({ minAppVersion }), [], minAppVersion)
  }
})

test('allowMultipleInstances: old plugins without a tool tab remain valid', () => {
  for (const contributes of [undefined, null, {}, { toolTab: null }, { toolTab: { title: 'multi' } }]) {
    assert.deepStrictEqual(multiInstancePlugin({ minAppVersion: '0.9.89', contributes }), [])
  }
})

test('allowMultipleInstances: malformed minimum version cannot bypass the feature gate', () => {
  for (const minAppVersion of ['', 'invalid', '0.9..99']) {
    assert.equal(multiInstancePlugin({ minAppVersion }).length, 1, minAppVersion)
  }
})

// ---- headless ---------------------------------------------------------------

function headlessPlugin(overrides = {}, files = {}) {
  const manifest = {
    schemaVersion: 1, id: 'com.example.headless', name: 'headless', version: '1.0.0',
    minAppVersion: '0.9.98', entrypoint: 'main.js', headless: true,
    permissions: ['app.startup_contributions', 'app.run_on_startup'],
    contributes: { startup: { activationEvents: ['app.startup'] } },
    ...overrides,
  }
  return warningsForZip({
    'manifest.json': JSON.stringify(manifest),
    'main.js': '// no api usage',
    ...files,
  })
}

test('headless: תוסף תקין עובר', () => {
  const r = headlessPlugin()
  assert.deepStrictEqual(r.errors, [], r.errors.join(' | '))
})

test('headless: קובץ כניסה שאינו JS נחסם', () => {
  const r = headlessPlugin({ entrypoint: 'index.html' }, { 'index.html': '<html dir="rtl" lang="he"></html>' })
  assert.ok(r.errors.some((e) => e.includes('חייב להיות קובץ JS')), r.errors.join(' | '))
})

test('headless: background.entrypoint נחסם', () => {
  const r = headlessPlugin({
    contributes: { background: { entrypoint: 'main.js' }, startup: { activationEvents: ['app.startup'] } },
  })
  assert.ok(r.errors.some((e) => e.includes('contributes.background.entrypoint')), r.errors.join(' | '))
})

test('headless: בלי דרך להתעורר נחסם', () => {
  const r = headlessPlugin({ contributes: {} })
  assert.ok(r.errors.some((e) => e.includes('אין שום דרך לפעול')), r.errors.join(' | '))
})

test('headless: פקד שפותח את הדף אינו נחשב דרך להתעורר, ו-openPlugin נחסם', () => {
  const r = headlessPlugin({
    permissions: ['app.startup_contributions', 'app.run_on_startup', 'reader.toolbar'],
    contributes: { startup: { toolbarItems: [{ id: 'a', label: 'כלי', openPlugin: true }] } },
  })
  assert.ok(r.errors.some((e) => e.includes('אין שום דרך לפעול')), r.errors.join(' | '))
  assert.ok(r.errors.some((e) => e.includes('openPlugin')), r.errors.join(' | '))
})

test('headless: בלי app.run_on_startup נחסם', () => {
  const r = headlessPlugin({ permissions: ['app.startup_contributions'] })
  assert.ok(r.errors.some((e) => e.includes('"app.run_on_startup"')), r.errors.join(' | '))
})

test('headless: contributes.toolTab ו-minAppVersion ישן נחסמים', () => {
  const r = headlessPlugin({
    minAppVersion: '0.9.97',
    contributes: { toolTab: { title: 'headless' }, startup: { activationEvents: ['app.startup'] } },
  })
  assert.ok(r.errors.some((e) => e.includes('contributes.toolTab')), r.errors.join(' | '))
  assert.ok(r.errors.some((e) => e.includes('0.9.98')), r.errors.join(' | '))
})

test('headless: ערך שאינו bool נחסם, ותוסף רגיל אינו מושפע', () => {
  const bad = headlessPlugin({ headless: 'yes' })
  assert.ok(bad.errors.some((e) => e.includes('השדה headless')), bad.errors.join(' | '))
  const regular = warningsForZip({
    'manifest.json': JSON.stringify({
      schemaVersion: 1, id: 'com.example.regular', name: 'regular', version: '1.0.0',
      minAppVersion: '0.9.96', entrypoint: 'index.js', permissions: [],
    }),
    'index.js': '// no api usage',
  })
  assert.deepStrictEqual(regular.errors, [], regular.errors.join(' | '))
})

// ---- platforms ----------------------------------------------------------------

const {
  PLATFORMS,
  PLATFORM_LIMITED_METHODS,
  validatePlatformsField,
  normalizePlatforms,
  analyzePlatforms,
  formatPlatformsCell,
} = require('../src/platforms')

function platformsPlugin(manifestOverrides = {}, code = '// no api usage', extraFiles = {}) {
  return warningsForZip({
    'manifest.json': JSON.stringify({
      schemaVersion: 1, id: 'com.example.plat', name: 'plat', version: '1.0.0',
      minAppVersion: '0.9.98', entrypoint: 'index.js', permissions: [],
      ...manifestOverrides,
    }),
    'index.js': code,
    ...extraFiles,
  })
}

test('platforms: שדה חסר תקין; ערכים חוקיים עוברים', () => {
  assert.deepStrictEqual(validatePlatformsField(undefined), [])
  assert.deepStrictEqual(validatePlatformsField(['windows', 'android']), [])
  assert.deepStrictEqual(validatePlatformsField([...PLATFORMS]), [])
})

test('platforms: לא-מערך, ריק, ערך לא מוכר וכפילות נחסמים', () => {
  assert.strictEqual(validatePlatformsField('windows').length, 1)
  assert.ok(validatePlatformsField([])[0].includes('ריק'))
  assert.ok(validatePlatformsField(['windows', 'win32'])[0].includes('"win32"'))
  assert.ok(validatePlatformsField(['Windows'])[0].includes('"Windows"'))
  assert.ok(validatePlatformsField([1])[0].includes('ערך לא חוקי'))
  assert.ok(validatePlatformsField(['linux', 'linux'])[0].includes('פעמיים'))
})

test('platforms: normalizePlatforms מסדר, מסיר כפילויות וזבל, null כשאין', () => {
  assert.deepStrictEqual(normalizePlatforms(['ios', 'windows', 'ios', 'x']), ['windows', 'ios'])
  assert.strictEqual(normalizePlatforms(undefined), null)
  assert.strictEqual(normalizePlatforms([]), null)
  assert.strictEqual(normalizePlatforms('windows'), null)
})

test('platforms: כלל המניפסט חוסם ערך לא חוקי בתוסף מלא', () => {
  const r = platformsPlugin({ platforms: ['windows', 'web'] })
  assert.ok(r.errors.some((e) => e.includes('"web"')), r.errors.join(' | '))
  const ok = platformsPlugin({ platforms: ['windows', 'linux'] })
  assert.deepStrictEqual(ok.errors, [], ok.errors.join(' | '))
  assert.deepStrictEqual(ok.platforms.declared, ['windows', 'linux'])
})

test('platforms: מפת המגבלות מכילה רק פלטפורמות חוקיות', () => {
  for (const [method, info] of Object.entries(PLATFORM_LIMITED_METHODS)) {
    assert.ok(info.platforms.length > 0, method)
    for (const p of info.platforms) assert.ok(PLATFORMS.includes(p), `${method}: ${p}`)
  }
})

test('platforms: בלי קריאות מוגבלות — מוסק כל הפלטפורמות, ללא המלצה', () => {
  const r = platformsPlugin({}, "Otzaria.call('app.getTheme')")
  assert.deepStrictEqual(r.platforms.inferred, [...PLATFORMS])
  assert.strictEqual(r.platforms.suggestion, null)
  assert.deepStrictEqual(r.platforms.mismatches, [])
})

test('platforms: shortcut.create + הצהרה על android → ממצא מייעץ בלבד', () => {
  const r = platformsPlugin(
    { platforms: ['windows', 'android'] },
    "document.querySelector('#b').onclick = () => Otzaria.call('shortcut.create', { label: 'x' })",
  )
  assert.deepStrictEqual(r.platforms.inferred, ['windows', 'linux', 'macos'])
  assert.strictEqual(r.platforms.mismatches.length, 1)
  assert.deepStrictEqual(r.platforms.mismatches[0].platforms, ['android'])
  assert.ok(!r.warnings.some((w) => w.includes('platforms')), r.warnings.join(' | '))
  assert.strictEqual(r.platforms.heuristic, true)
})

test('platforms: קריאה עם הגנת פלטפורמה נשארת ממצא מייעץ, בלי להכשיל', () => {
  const code = [
    "let platform",
    "Otzaria.on('plugin.boot', (payload) => { platform = payload.app.platform })",
    "const isDesktop = () => ['windows', 'macos', 'linux'].includes(platform)",
    "if (isDesktop()) Otzaria.call('shortcut.create', { label: 'x' })",
  ].join('\n')
  const r = platformsPlugin({ platforms: ['windows', 'android'] }, code)
  assert.strictEqual(r.platforms.mismatches.length, 1)
  assert.deepStrictEqual(r.platforms.inferred, ['windows', 'linux', 'macos'])
  assert.ok(!r.warnings.some((w) => w.includes('platforms')))
  assert.ok(r.platforms.mismatches[0].message.includes('אינה בודקת זרימת קוד'))
})

test('platforms: בדיקה שמופיעה רק בהערה אינה נחשבת הגנה', () => {
  const r = platformsPlugin(
    { platforms: ['android'] },
    "// if (isDesktop())\nOtzaria.call('shortcut.create', { label: 'x' })",
  )
  assert.strictEqual(r.platforms.mismatches.length, 1)
})

test('platforms: בלי הצהרה + ui.print → המלצה (לא אזהרה)', () => {
  const r = platformsPlugin({}, "Otzaria.call('ui.print')\nOtzaria.call('ui.exportPdf')")
  assert.deepStrictEqual(r.platforms.inferred, ['windows', 'linux', 'macos', 'ios'])
  assert.ok(r.platforms.suggestion)
  assert.ok(r.platforms.suggestion.message.includes('"platforms"'))
  assert.ok(!r.warnings.some((w) => w.includes('platforms')), r.warnings.join(' | '))
})

test('platforms: הצטברות מגבלות — חיתוך (shortcut.create ∩ ui.print = דסקטופ)', () => {
  const r = platformsPlugin({}, "Otzaria.call('shortcut.create', {})\nOtzaria.call('ui.print')")
  assert.deepStrictEqual(r.platforms.inferred, ['windows', 'linux', 'macos'])
})

test('platforms: הצהרה תואמת לקוד — אין אזהרה', () => {
  const r = platformsPlugin({ platforms: ['windows', 'macos'] }, "Otzaria.call('shortcut.create', {})")
  assert.deepStrictEqual(r.platforms.mismatches, [])
  assert.strictEqual(r.platforms.suggestion, null)
})

test('platforms: הערות "degraded" (fonts.listInstalled) אינן משנות את ההסקה', () => {
  const r = platformsPlugin({}, "Otzaria.call('fonts.listInstalled')")
  assert.deepStrictEqual(r.platforms.inferred, [...PLATFORMS])
  assert.ok(r.platforms.notes.some((n) => n.method === 'fonts.listInstalled'))
})

test('platforms: מודול headless אינו מוציא Linux מהאומדן בגלל מקור אחסון תלוי התקנה', () => {
  const r = headlessPlugin({}, { 'main.js': "import { x } from './lib.js'\nx()" })
  assert.deepStrictEqual(r.platforms.inferred, [...PLATFORMS])
  assert.ok(r.platforms.notes.some((n) => n.method === 'import/export (ES module)' && n.message.includes('Linux')))
  const bundled = headlessPlugin({}, { 'main.js': "const importer = 1 // import { x } from './lib.js'" })
  assert.deepStrictEqual(bundled.platforms.inferred, [...PLATFORMS])
  assert.ok(!bundled.platforms.notes.some((n) => n.method === 'import/export (ES module)'))
})

test('platforms: analyzePlatforms ישירות ותא הסיכום', () => {
  const files = new Map([['a.js', "Otzaria.call('shortcut.create')"]])
  const apiUsage = new Map([['shortcut.create', new Set(['a.js'])]])
  const r = analyzePlatforms({ manifest: { platforms: ['ios'], entrypoint: 'a.js' }, files, apiUsage })
  assert.strictEqual(r.mismatches.length, 1)
  assert.ok(formatPlatformsCell(r).includes('הוצהר: ios'))
  assert.ok(formatPlatformsCell(r).includes('⚠️'))
  const none = analyzePlatforms({ manifest: { entrypoint: 'a.js' }, files: new Map(), apiUsage: new Map() })
  assert.strictEqual(formatPlatformsCell(none), 'הוצהר: לא הוצהר · אומדן זמינות API: כולן')
  assert.strictEqual(formatPlatformsCell(null), '—')
})

test('platforms: buildManifest שומר את הערך הגולמי ומסמן declared', () => {
  const m = buildManifest({ id: 'a', name: 'a', version: '1.0.0', entrypoint: 'i.html', platforms: ['linux'] })
  assert.deepStrictEqual(m.platforms, ['linux'])
  assert.strictEqual(m.declared.platforms, true)
  const none = buildManifest({ id: 'a', name: 'a', version: '1.0.0', entrypoint: 'i.html' })
  assert.strictEqual(none.platforms, undefined)
  assert.strictEqual(none.declared.platforms, false)
  assert.ok(validateManifestFields({ manifest: { ...m, platforms: [] }, validPermissions: new Set(), rules: ['platforms'] })[0].includes('ריק'))
})

test('platforms: הייצוא הציבורי (index.js) כולל את ה-API החדש', () => {
  const pkg = require('../src/index')
  assert.strictEqual(typeof pkg.analyzePlatforms, 'function')
  assert.strictEqual(typeof pkg.validatePlatformsField, 'function')
  assert.deepStrictEqual(pkg.PLATFORMS, PLATFORMS)
  assert.ok(pkg.ALL_MANIFEST_RULES.includes('platforms'))
})

test('platforms: אזכור פלטפורמה לא קשור אינו מסתיר קריאה מוגבלת', () => {
  const snippets = [
    "console.log(device.platform)",
    "const help = 'app.getInfo'",
    "const isDesktop = true",
    "if (device.platform === 'android') showHelp()",
  ]
  for (const prefix of snippets) {
    const r = platformsPlugin({ platforms: ['android'] }, `${prefix}\nOtzaria.call('shortcut.create')`)
    assert.deepStrictEqual(r.platforms.inferred, ['windows', 'linux', 'macos'], prefix)
    assert.strictEqual(r.platforms.mismatches.length, 1, prefix)
  }
})

test('platforms: כל מקורות הקריאה נשמרים, גם אם בקובץ אחר יש בדיקת פלטפורמה', () => {
  const r = platformsPlugin({ platforms: ['ios'] }, "Otzaria.call('shortcut.create')", {
    'other.js': "if (device.platform === 'windows') Otzaria.shortcut.create()",
  })
  assert.deepStrictEqual(r.platforms.limited[0].sources.sort(), ['index.js', 'other.js'])
  assert.strictEqual(r.platforms.mismatches.length, 1)
})

test('platforms: תוצאות הן עותקים נפרדים ומפת ההגבלות אינה ניתנת לשינוי', () => {
  const one = platformsPlugin({}, "Otzaria.call('ui.print')").platforms
  one.inferred.length = 0
  one.limited[0].platforms.length = 0
  const two = platformsPlugin({}, "Otzaria.call('ui.print')").platforms
  assert.deepStrictEqual(two.inferred, ['windows', 'linux', 'macos', 'ios'])
  assert.deepStrictEqual(two.limited[0].platforms, two.inferred)
  assert.ok(Object.isFrozen(PLATFORM_LIMITED_METHODS['ui.print'].platforms))
})

test('platforms: Action emits advisory, JSON and summary while fail-on-warnings stays green', () => {
  const { spawnSync } = require('child_process')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'otz-platform-action-'))
  try {
    const plugin = path.join(tmp, 'plugin')
    fs.mkdirSync(plugin)
    fs.writeFileSync(path.join(plugin, 'manifest.json'), JSON.stringify({
      schemaVersion: 1, id: 'com.example.platform-test', name: 'platform test', version: '1.0.0',
      minAppVersion: '0.9.98', entrypoint: 'index.js', permissions: ['ui.create_shortcut'],
      platforms: ['android', 'windows'],
    }))
    fs.writeFileSync(path.join(plugin, 'index.js'),
      "if (device.platform === 'windows') Otzaria.call('shortcut.create')")
    const preload = path.join(tmp, 'preload.cjs')
    fs.writeFileSync(preload,
      `const api = require(${JSON.stringify(require.resolve('../src/apiSpec'))});\n` +
      'api.getApiSpec = async () => api.buildFallbackSpec();\n' +
      "global.fetch = async () => { throw new Error('unexpected network call in Action test') };\n")
    const output = path.join(tmp, 'output')
    const summary = path.join(tmp, 'summary')
    const run = spawnSync(process.execPath, ['--require', preload, path.join(__dirname, '../src/action.js')], {
      cwd: tmp,
      env: {
        INPUT_PATH: plugin, INPUT_PUBLISH: 'false', 'INPUT_FAIL-ON-WARNINGS': 'true',
        GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
      },
      encoding: 'utf8', timeout: 10000,
    })
    assert.strictEqual(run.status, 0, `${run.error || ''}\n${run.stdout}\n${run.stderr}`)
    assert.ok(run.stdout.includes('NOTICE:') && run.stdout.includes('אינה בודקת זרימת קוד'))
    const outputs = fs.readFileSync(output, 'utf8')
    const platforms = JSON.parse(outputs.match(/platforms<<ghadelimiter_platforms\n([^\n]+)\n/)[1])
    assert.deepStrictEqual(platforms['com.example.platform-test'], {
      declared: ['windows', 'android'], inferred: ['windows', 'linux', 'macos'], heuristic: true,
    })
    assert.ok(outputs.includes('passed<<ghadelimiter_passed\ntrue\n'))
    assert.ok(outputs.includes('total-warnings<<ghadelimiter_total-warnings\n0\n'))
    assert.ok(fs.readFileSync(summary, 'utf8').includes('אומדן זמינות API'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

Promise.all(pending).then(() => {
  process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
  process.exit(failed > 0 ? 1 : 0)
})
