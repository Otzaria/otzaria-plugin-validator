'use strict'

const { DEFAULT_SPEC_URL } = require('../src/apiSpec')
const { validateFullSpecJson } = require('../scripts/validate-spec')
const { sourceUrl, fetchText, changedFields } = require('../scripts/spec-source')
const vendored = require('../src/spec.json')
const source = require('../src/spec-source.json')

async function main() {
  const live = process.argv.includes('--live')
  const url = live ? DEFAULT_SPEC_URL : sourceUrl(source)
  let upstream
  try {
    const text = await fetchText(url)
    upstream = validateFullSpecJson(text)
  } catch (err) {
    const message = `SDK source could not be verified: ${err.message}`
    if (process.argv.includes('--require-live')) throw new Error(message)
    console.warn(`Skipped: ${message}. No comparison was performed. Use --require-live in CI.`)
    return
  }
  const changed = changedFields(vendored, upstream)
  if (changed.length) throw new Error(
    `src/spec.json differs from ${url}: ${changed.join(', ')}. Run npm run sync:spec.`
  )
  console.log(`SDK spec matches every field of ${url}`)
}

main().catch((err) => {
  console.error(err.message || err)
  process.exitCode = 1
})
