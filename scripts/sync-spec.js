#!/usr/bin/env node
'use strict'

const fs = require('fs')
const path = require('path')
const { validateFullSpecJson } = require('./validate-spec')
const { fetchText, sourceUrl, SPEC_PATH, SOURCE_PATH } = require('./spec-source')

async function syncSpec(args = process.argv.slice(2)) {
  const fromIndex = args.indexOf('--from')
  const refIndex = args.indexOf('--ref')
  if (fromIndex !== -1 && refIndex !== -1) throw new Error('Use either --from or --ref')
  if (fromIndex !== -1 && !args[fromIndex + 1]) throw new Error('--from requires a path or URL')
  if (refIndex !== -1 && !args[refIndex + 1]) throw new Error('--ref requires a Git ref')

  let source
  let text
  if (fromIndex !== -1) {
    const from = args[fromIndex + 1]
    text = /^https?:\/\//.test(from)
      ? await fetchText(from)
      : fs.readFileSync(fs.statSync(from).isDirectory()
        ? path.join(from, 'docs', 'plugin-sdk', 'spec.json') : from, 'utf8')
  } else {
    const ref = refIndex === -1 ? 'dev' : args[refIndex + 1]
    // Resolve the last spec change, not every unrelated application commit.
    const commits = JSON.parse(await fetchText(
      'https://api.github.com/repos/Otzaria/otzaria/commits?' +
      new URLSearchParams({ path: 'docs/plugin-sdk/spec.json', sha: ref, per_page: '1' })
    ))
    if (!Array.isArray(commits) || !/^[a-f0-9]{40}$/.test(commits[0]?.sha || '')) {
      throw new Error('Could not resolve the SDK spec commit')
    }
    source = { repository: 'Otzaria/otzaria', commit: commits[0].sha, path: 'docs/plugin-sdk/spec.json' }
    text = await fetchText(sourceUrl(source))
  }
  validateFullSpecJson(text)
  const changed = !fs.existsSync(SPEC_PATH) || fs.readFileSync(SPEC_PATH, 'utf8') !== text
  if (changed) fs.writeFileSync(SPEC_PATH, text)
  if (source) fs.writeFileSync(SOURCE_PATH, JSON.stringify(source, null, 2) + '\n')
  console.log(changed ? 'src/spec.json updated.' : 'src/spec.json is already up to date.')
  if (!source) console.log('Local preview only; run sync:spec after committing the upstream spec to record its source.')
  return { changed, source }
}

if (require.main === module) syncSpec().catch((err) => {
  console.error(err.message || err)
  process.exitCode = 1
})

module.exports = { syncSpec }
