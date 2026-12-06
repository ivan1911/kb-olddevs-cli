import { gitCommonDir, readBinding } from './binding.js'
import { resolveProfile, type AuthOptions } from './config.js'
import { gitEnvironment, withGitSnapshot } from './git.js'
import { readCommitDelta } from './git-history.js'
import type { Prompts } from './prompts.js'
import { getSyncState, pushSync, uploadAsset } from './sync-api.js'
import { syncDocumentAssets } from './sync-assets.js'
import { readDocuments } from './sync-documents.js'

interface SyncOptions extends AuthOptions {
  project?: string
  repository?: string
  ref?: string
  wait?: boolean
}

interface SyncRuntime {
  cwd: string
  env: NodeJS.ProcessEnv
  stdout: (text: string) => void
  interactive: boolean
  prompts: Prompts
}

const indexingReasons = new Set([
  'Local embedding service request failed',
  'Local embedding service rejected the chunk input',
  'Local embedding service returned malformed data',
  'Local embedding service returned an unexpected model',
  'Embedding service returned an unexpected number of vectors',
  'Embedding service returned an invalid vector',
  'Embedding service returned a zero vector',
])

function safeIndexingWarning(warning: unknown, code: unknown) {
  if (code === 'indexing_timeout') return 'Search indexing is still in progress. Retry kb-cli sync --wait to check pending chunks.'
  const fallback = 'The Contour reported an indexing problem. Check the server logs.'
  if (typeof warning !== 'string') return fallback
  const retry = 'Retry the push or run kb sync to index pending chunks.'
  const [message, guidance] = warning.split('. ', 2)
  const prefix = 'Search indexing failed: '
  const reason = message.startsWith(prefix) ? message.slice(prefix.length) : undefined
  const dimension = /^Embedding service returned a vector incompatible with Contour dimension [1-9][0-9]{0,8}$/
  if (guidance === retry && (message === 'Search indexing failed' ||
    (reason && (indexingReasons.has(reason) || dimension.test(reason))))) return message + '. ' + retry
  return fallback
}

export async function sync(options: SyncOptions, io: SyncRuntime) {
  const env = gitEnvironment(io.env)
  const commonDir = await gitCommonDir(io.cwd, env)
  if (!commonDir) throw new Error('Run kb-cli sync inside a Git checkout.')
  const binding = await readBinding(commonDir)
  const profile = await resolveProfile(options, io.env, binding?.profile)
  let project = options.project ?? io.env.KB_PROJECT ?? binding?.project
  let repository = options.repository ?? io.env.KB_REPOSITORY ?? binding?.repository
  if (io.interactive) {
    project ??= (await io.prompts.text('Project slug')).trim()
    repository ??= (await io.prompts.text('push Repository slug')).trim()
  }
  const slug = /^[a-z0-9][a-z0-9._-]*$/
  if (!project || !repository || !slug.test(project) || !slug.test(repository)) {
    throw new Error('Set valid Project and Repository slugs with --project and --repository or KB_PROJECT and KB_REPOSITORY.')
  }

  const path = '/projects/' + encodeURIComponent(project) + '/repositories/' + encodeURIComponent(repository)
  const state = await getSyncState(profile, path)
  const ref = options.ref ?? 'refs/heads/' + state.default_branch
  const { result, uploaded, skipped } = await withGitSnapshot(io.cwd, env, ref, async snapshot => {
    const tree = await snapshot.readTree()
    const docs = await readDocuments(tree)
    const history = await readCommitDelta(snapshot, state.indexed_commit_shas)
    const { assets, uploaded, skipped } = await syncDocumentAssets(tree, docs.documents, state.asset_hashes,
      async (asset, content, checked, total) => {
        io.stdout(`Uploading Document Asset (${content.length} bytes, ${checked}/${total} paths checked)\n`)
        await uploadAsset(profile, path, asset, content)
      })
    const result = await pushSync(profile, path, state.etag, { commit_sha: snapshot.sha, ...docs, ...history, assets }, Boolean(options.wait))
    return { result, uploaded, skipped }
  })

  io.stdout([
    'Synced ' + result.commit_sha,
    `Documents: ${result.created} created, ${result.updated} updated, ${result.closed} closed`,
    'Document Proposals merged: ' + result.proposals_merged,
    `Commits: ${result.commits_added} added, ${result.commits_removed} removed`,
    `Document Assets: ${uploaded} uploaded, ${skipped} skipped`,
    'Indexing: ' + result.indexing,
    ...(result.indexing === 'failed'
      ? ['Indexing warning: ' + safeIndexingWarning(result.indexing_warning, result.indexing_warning_code)] : []),
  ].join('\n').replaceAll(profile.token, '[redacted]') + '\n')
}
