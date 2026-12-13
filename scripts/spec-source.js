'use strict'

const path = require('path')
const { isDeepStrictEqual } = require('util')

const SPEC_PATH = path.join(__dirname, '..', 'src', 'spec.json')
const SOURCE_PATH = path.join(__dirname, '..', 'src', 'spec-source.json')

function sourceUrl(source) {
  if (source?.repository !== 'Otzaria/otzaria' ||
      source.path !== 'docs/plugin-sdk/spec.json' || !/^[a-f0-9]{40}$/.test(source.commit || '')) {
    throw new Error('Invalid SDK source; run npm run sync:spec')
  }
  return `https://raw.githubusercontent.com/${source.repository}/${source.commit}/${source.path}`
}

async function fetchText(url) {
  const response = await fetch(url, {
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
    headers: { 'User-Agent': 'otzaria-plugin-validator' },
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`)
  return response.text()
}

// Compare complete nested fields, including fields added by future generators.
function changedFields(bundled, upstream) {
  const keys = new Set([...Object.keys(bundled), ...Object.keys(upstream)])
  return [...keys].filter((key) => !isDeepStrictEqual(bundled[key], upstream[key]))
}

module.exports = { sourceUrl, fetchText, changedFields, SPEC_PATH, SOURCE_PATH }
