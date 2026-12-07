import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { request, readJson } from './api.js'
import type { ApiError, ErrorCode, PushResult as PushResultSchema, SyncState as SyncStateSchema } from './api-schema.gen.js'
import type { Profile } from './config.js'
import { gitSha } from './git.js'
import type { readCommitDelta } from './git-history.js'
import type { readDocuments } from './sync-documents.js'

// The response fields this client reads, typed by the Contour schema (src/api-schema.gen.ts).
// `etag` comes from the response header, not the body.
export type SyncState = Pick<SyncStateSchema, 'default_branch' | 'indexed_commit_shas' | 'asset_hashes'> & { etag: string }

export interface SnapshotAsset {
  path: string
  sha256: string
}

type PushSnapshot = { commit_sha: string, assets: SnapshotAsset[] } &
  Awaited<ReturnType<typeof readDocuments>> & Awaited<ReturnType<typeof readCommitDelta>>

const resultCounters = ['created', 'updated', 'closed', 'proposals_merged', 'commits_added', 'commits_removed'] as const
type PushResult = Pick<PushResultSchema,
  (typeof resultCounters)[number] | 'commit_sha' | 'indexing' | 'indexing_warning' | 'indexing_warning_code'>

const pullRepository = 'This Repository uses pull sync. Select a push Repository.'
// Fields of the schema's `ApiError`, but `unknown`: the body comes from a Contour of any version.
type SyncDiagnostic = Partial<Record<keyof ApiError, unknown>>

// Compare a refusal code with a code the schema declares, so a typo or a removed code fails to compile.
function hasCode(diagnostic: SyncDiagnostic, code: ErrorCode) {
  return diagnostic.code === code
}

// A refusal carries its `code` and extensions (`rule`, `missing_hashes`, the secret context) either
// at the top level of the body (`{code, detail, ...}`) or nested in `detail` (`{detail: {code, ...}}`).
// Older Contours use the nested form for push-sync, newer ones the flat form everywhere.
function diagnosticOf(body: unknown): SyncDiagnostic | null {
  const isObject = (value: unknown): value is SyncDiagnostic => typeof value === 'object' && value !== null
  if (!isObject(body)) return null
  if (typeof body.code === 'string') return body
  return isObject(body.detail) && typeof body.detail.code === 'string' ? body.detail : null
}

function secretContext(diagnostic: SyncDiagnostic, snapshot: PushSnapshot, token: string) {
  if (typeof diagnostic.path === 'string') {
    const path = JSON.stringify(diagnostic.path.replaceAll(token, '[redacted]'))
    if (snapshot.documents.some(document => document.path === diagnostic.path)) return 'Document ' + path
    if (snapshot.assets.some(asset => asset.path === diagnostic.path)) return 'Document Asset ' + path
  }
  if (typeof diagnostic.path_sha256 === 'string' && /^[a-f0-9]{64}$/.test(diagnostic.path_sha256)) {
    const matches = ({ path }: { path: string }) => createHash('sha256').update(path).digest('hex') === diagnostic.path_sha256
    if (snapshot.documents.some(matches) || snapshot.assets.some(matches)) return 'path with SHA-256 ' + diagnostic.path_sha256
  }
  if (snapshot.commits.some(commit => commit.sha === diagnostic.commit_sha)) return 'Commit ' + diagnostic.commit_sha
  return 'the sync snapshot'
}

// Source of truth: kb-olddevs-app/src/kb/infra/secret_scanner.py. Only these exact names are
// printed, so a server-supplied string (possibly a token) can never reach the output.
const secretRules = new Set([
  'private-key', 'kb-token', 'aws-access-key', 'github-token', 'gitlab-token', 'slack-token',
  'anthropic-api-key', 'openai-api-key', 'jwt', 'bearer-token', 'url-password', 'dsn-password', 'secret-assignment',
])

function secretRule(rule: unknown): string {
  return typeof rule === 'string' && secretRules.has(rule) ? ' (' + rule + ')' : ''
}

async function checkResponse(response: Response, action: string, push?: { snapshot: PushSnapshot, token: string }) {
  if (response.ok) return
  const status = '(HTTP ' + response.status + ').'
  const body: { detail?: unknown } | null = await response.json().catch(() => null)
  const detail = typeof body?.detail === 'string' ? body.detail : ''
  switch (response.status) {
    case 401: throw new Error('Contour authentication failed ' + status + ' Run kb-cli login or check KB_TOKEN.')
    case 403: throw new Error('Sync requires an Actor token with write or admin scope ' + status)
    case 404: throw new Error('Project or Repository was not found ' + status)
    case 409: throw new Error(/\bpull\b/i.test(detail) ? pullRepository + ' ' + status :
      'Repository state changed during sync ' + status + ' Retry kb-cli sync to read the latest state.')
    case 413: throw new Error('The sync snapshot exceeds the Contour size limit ' + status)
    case 422: {
      const diagnostic = diagnosticOf(body) ?? {}
      if (hasCode(diagnostic, 'secret_detected') && push) {
        const context = secretContext(diagnostic, push.snapshot, push.token)
        throw new Error('Secret detected' + secretRule(diagnostic.rule) + ' in ' + context + ' ' + status +
          ' Remove it from the synced Git history and retry.')
      }
      if (hasCode(diagnostic, 'invalid_manifest')) {
        throw new Error('Invalid .kb.yaml or Document selection ' + status + ' Check the committed manifest.')
      }
      if (hasCode(diagnostic, 'missing_assets')) {
        throw new Error('Contour is missing Document Assets ' + status + ' Retry kb-cli sync to upload missing assets.')
      }
      throw new Error('Contour rejected the sync snapshot ' + status + ' Check the committed Documents and Git history.')
    }
    case 428: throw new Error('The sync-state ETag is required ' + status + ' Retry kb-cli sync to read the latest state.')
    default: throw new Error(action + ' failed ' + status)
  }
}

function hashes(value: unknown, pattern: RegExp): value is string[] {
  return Array.isArray(value) && value.every(hash => typeof hash === 'string' && pattern.test(hash))
}

function isEtag(value: string) {
  return /^"[^"\x00-\x20\x7f]+"$/.test(value)
}

function isSyncStateBody(value: unknown): value is Omit<SyncState, 'etag'> & { sync_mode: 'push' } {
  const body = value as Partial<SyncState> & { sync_mode?: string } | null
  return body?.sync_mode === 'push' &&
    typeof body.default_branch === 'string' && body.default_branch !== '' &&
    hashes(body.indexed_commit_shas, gitSha) && hashes(body.asset_hashes, /^[0-9a-f]{64}$/)
}

export async function getSyncState(profile: Profile, path: string): Promise<SyncState> {
  const response = await request(profile, path + '/sync-state')
  await checkResponse(response, 'Reading sync state')
  const data = await readJson(response, 'sync-state') as { sync_mode?: string } | null
  if (data?.sync_mode === 'pull') throw new Error(pullRepository)
  const etag = response.headers.get('etag')
  if (!isSyncStateBody(data) || !etag || !isEtag(etag)) throw new Error('Invalid sync-state response from the Contour API.')
  return { etag, default_branch: data.default_branch, indexed_commit_shas: data.indexed_commit_shas, asset_hashes: data.asset_hashes }
}

async function rejectAssetUpload(response: Response, asset: SnapshotAsset, token: string): Promise<never> {
  // The rejection may be for a secret in the path itself.
  const identifier = response.headers.get('X-Asset-Path-Checked') === 'true'
    ? JSON.stringify(asset.path.replaceAll(token, '[redacted]'))
    : 'with SHA-256 ' + asset.sha256
  const label = 'Document Asset ' + identifier
  const status = '(HTTP ' + response.status + ').'
  const body = diagnosticOf(await response.json().catch(() => null)) ?? {}
  if (response.status === 413) throw new Error(label + ' exceeds the Contour size limit ' + status)
  if (hasCode(body, 'secret_detected')) {
    throw new Error('Secret detected' + secretRule(body.rule) + ' in ' + label + ' ' + status +
      ' Remove it from the committed asset or its path and retry.')
  }
  if (hasCode(body, 'invalid_asset_format')) {
    throw new Error(label + ' content does not match its declared format ' + status)
  }
  if (hasCode(body, 'asset_digest_mismatch')) {
    throw new Error(label + ' SHA-256 does not match the uploaded bytes ' + status)
  }
  throw new Error('Contour rejected ' + label + ' ' + status + ' Check the committed asset path and file format.')
}

export async function uploadAsset(profile: Profile, path: string, asset: SnapshotAsset, body: Buffer<ArrayBuffer>) {
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' }
  let url = path + '/assets/' + asset.sha256
  // Header values cannot preserve arbitrary Unicode or leading/trailing whitespace.
  if (/^[!-~](?:[ -~]*[!-~])?$/.test(asset.path)) headers['X-Asset-Path'] = asset.path
  else url += '?' + new URLSearchParams({ path: asset.path })
  const response = await request(profile, url, { method: 'PUT', headers, body, signal: AbortSignal.timeout(120_000) })
  if (response.status === 413 || response.status === 422) await rejectAssetUpload(response, asset, profile.token)
  await checkResponse(response, 'Uploading Document Asset')
  await response.body?.cancel().catch(() => undefined)
}

function isPushResult(value: unknown, commitSha: string): value is PushResult {
  const result = value as PushResult | null
  return !!result && result.commit_sha === commitSha &&
    ['queued', 'completed', 'failed'].includes(result.indexing) &&
    resultCounters.every(name => Number.isSafeInteger(result[name]) && result[name] >= 0)
}

export async function pushSync(profile: Profile, path: string, etag: string, snapshot: PushSnapshot, wait: boolean): Promise<PushResult> {
  const response = await request(profile, path + '/push-sync' + (wait ? '?wait=true' : ''), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'If-Match': etag },
    body: gzipSync(JSON.stringify(snapshot)),
    ...(wait && { signal: null }),
  })
  await checkResponse(response, 'Pushing Git snapshot', { snapshot, token: profile.token })
  const result = await readJson(response, 'push-sync')
  if (!isPushResult(result, snapshot.commit_sha)) throw new Error('Invalid push-sync response from the Contour API.')
  return result
}
