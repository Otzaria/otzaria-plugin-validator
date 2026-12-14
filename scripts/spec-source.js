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

const RETRYABLE_STATUSES = new Set([403, 429, 500, 502, 503, 504])
const MAX_ATTEMPTS = 3
const MAX_RETRY_DELAY_MS = 30000

function requestHeaders(url, token) {
  const headers = { 'User-Agent': 'otzaria-plugin-validator' }
  // Unauthenticated API calls share a 60/hour limit per runner IP, which makes
  // scheduled runs fail with HTTP 403. Send the token to the API host only.
  if (token && new URL(url).hostname === 'api.github.com') headers.Authorization = `Bearer ${token}`
  return headers
}

function retryDelayMs(response, attempt) {
  const retryAfter = Number(response?.headers?.get('retry-after'))
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, MAX_RETRY_DELAY_MS)
  return 2000 * 2 ** (attempt - 1)
}

async function fetchText(url, {
  fetchImpl = fetch,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  for (let attempt = 1; ; attempt++) {
    let response
    let failure
    try {
      response = await fetchImpl(url, {
        cache: 'no-store',
        signal: AbortSignal.timeout(15000),
        headers: requestHeaders(url, token),
      })
    } catch (err) {
      failure = err // network error or timeout: retry
    }
    if (response?.ok) return response.text()
    if (response) {
      failure = new Error(`HTTP ${response.status} from ${url}`)
      if (!RETRYABLE_STATUSES.has(response.status)) throw failure
    }
    if (attempt >= MAX_ATTEMPTS) throw failure
    await sleep(retryDelayMs(response, attempt))
  }
}

// Compare complete nested fields, including fields added by future generators.
function changedFields(bundled, upstream) {
  const keys = new Set([...Object.keys(bundled), ...Object.keys(upstream)])
  return [...keys].filter((key) => !isDeepStrictEqual(bundled[key], upstream[key]))
}

module.exports = { sourceUrl, fetchText, changedFields, SPEC_PATH, SOURCE_PATH }
