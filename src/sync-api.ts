import { gzipSync } from 'node:zlib'
import { request, readJson } from './api.js'
import type { Profile } from './config.js'
import { gitSha } from './git.js'
import type { readCommitDelta } from './git-history.js'
import type { readDocuments } from './sync-documents.js'

export interface SyncState {
  etag: string
  default_branch: string
  indexed_commit_shas: string[]
  asset_hashes: string[]
}

export interface SnapshotAsset {
  path: string
  sha256: string
}

type PushSnapshot = { commit_sha: string, assets: SnapshotAsset[] } &
  Awaited<ReturnType<typeof readDocuments>> & Awaited<ReturnType<typeof readCommitDelta>>

const resultCounters = ['created', 'updated', 'closed', 'proposals_merged', 'commits_added', 'commits_removed'] as const
type PushResult = Record<(typeof resultCounters)[number], number> & {
  commit_sha: string
  indexing: 'queued' | 'completed' | 'failed'
  indexing_warning?: string | null
}

const pullRepository = 'This Repository uses pull sync. Select a push Repository.'

async function checkResponse(response: Response, action: string) {
  if (response.ok) return
  const status = '(HTTP ' + response.status + ').'
  // Use the server's diagnostic to choose a message. Its text can include submitted paths or content.
  const body: { detail?: unknown } | null = await response.json().catch(() => null)
  const detail = typeof body?.detail === 'string' ? body.detail : ''
  switch (response.status) {
    case 401: throw new Error('Contour authentication failed ' + status + ' Run kb-cli login or check KB_TOKEN.')
    case 403: throw new Error('Sync requires an Actor token with write or admin scope ' + status)
    case 404: throw new Error('Project or Repository was not found ' + status)
    case 409: throw new Error(/\bpull\b/i.test(detail) ? pullRepository + ' ' + status :
      'Repository state changed during sync ' + status + ' Retry kb-cli sync to read the latest state.')
    case 413: throw new Error('The sync snapshot exceeds the Contour size limit ' + status)
    case 422:
      if (/secret detected/i.test(detail)) throw new Error('Secret detected in the sync snapshot ' + status + ' Remove it from the synced Git history and retry.')
      if (/\.kb\.yaml|manifest/i.test(detail)) throw new Error('Invalid .kb.yaml or Document selection ' + status + ' Check the committed manifest.')
      throw new Error('Contour rejected the sync snapshot ' + status + ' Check the committed Documents and Git history.')
    default: throw new Error(action + ' failed ' + status)
  }
}

function hashes(value: unknown, pattern: RegExp): value is string[] {
  return Array.isArray(value) && value.every(hash => typeof hash === 'string' && pattern.test(hash))
}

export async function getSyncState(profile: Profile, path: string): Promise<SyncState> {
  const response = await request(profile, path + '/sync-state')
  await checkResponse(response, 'Reading sync state')
  const data = await readJson(response, 'sync-state') as (Partial<SyncState> & { sync_mode?: string }) | null
  if (data?.sync_mode === 'pull') throw new Error(pullRepository)
  const etag = response.headers.get('etag')
  if (!data || data.sync_mode !== 'push' || !etag || !/^"[^"\x00-\x20\x7f]+"$/.test(etag) ||
    typeof data.default_branch !== 'string' || !data.default_branch ||
    !hashes(data.indexed_commit_shas, gitSha) || !hashes(data.asset_hashes, /^[0-9a-f]{64}$/)) {
    throw new Error('Invalid sync-state response from the Contour API.')
  }
  return { etag, default_branch: data.default_branch, indexed_commit_shas: data.indexed_commit_shas, asset_hashes: data.asset_hashes }
}

export async function pushSync(profile: Profile, path: string, etag: string, snapshot: PushSnapshot, wait: boolean): Promise<PushResult> {
  const response = await request(profile, path + '/push-sync' + (wait ? '?wait=true' : ''), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'If-Match': etag },
    body: gzipSync(JSON.stringify(snapshot)),
    ...(wait && { signal: null }),
  })
  await checkResponse(response, 'Pushing Git snapshot')
  const result = await readJson(response, 'push-sync') as PushResult | null
  if (!result || result.commit_sha !== snapshot.commit_sha ||
    !['queued', 'completed', 'failed'].includes(result.indexing) ||
    !resultCounters.every(name => Number.isSafeInteger(result[name]) && result[name] >= 0)) {
    throw new Error('Invalid push-sync response from the Contour API.')
  }
  return result
}
