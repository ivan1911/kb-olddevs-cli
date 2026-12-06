import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
export const gitSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
export const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function gitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([name]) => !name.toUpperCase().startsWith('GIT_') && name !== 'KB_TOKEN')),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0',
    GIT_GRAFT_FILE: devNull, GIT_TERMINAL_PROMPT: '0',
  }
}

type Git = (error: string, ...args: string[]) => Promise<Buffer<ArrayBuffer>>

function gitIn(cwd: string, env: NodeJS.ProcessEnv): Git {
  return async (error, ...args) => {
    try {
      const { stdout } = await exec('git', args, { cwd, env, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })
      return stdout
    } catch (cause) {
      throw new Error(error, { cause })
    }
  }
}

/** Absolute `--git-common-dir` of the checkout containing `cwd`; undefined without Git or outside a checkout. */
export async function gitCommonDir(cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    const stdout = await gitIn(cwd, gitEnvironment(env))('Cannot inspect the Git checkout.',
      'rev-parse', '--is-inside-work-tree', '--path-format=absolute', '--git-common-dir')
    const text = stdout.toString('utf8')
    if (text.startsWith('true\n')) return text.slice(5).replace(/\n$/, '')
  } catch (error) {
    // whoami can run without Git or outside a checkout.
    const code = (error as { cause?: { code?: number | string } }).cause?.code
    if (Number(code) !== 128 && code !== 'ENOENT') throw error
  }
}

export function nulRecords(data: Buffer) {
  if (data.length && data.at(-1) !== 0) throw new Error('Invalid NUL-delimited Git output.')
  const records = []
  for (let start = 0, end = data.indexOf(0); end !== -1; start = end + 1, end = data.indexOf(0, start)) {
    records.push(data.subarray(start, end))
  }
  return records
}

export interface GitTree {
  regularFiles: ReadonlyMap<string, string>
  readBlob: (objectId: string) => Promise<Buffer<ArrayBuffer>>
  hasManifest: boolean
}

export interface GitSnapshot {
  sha: string
  git: Git
  pinnedAttributes: boolean
  readTree: () => Promise<GitTree>
}

async function readTree(git: Git, sha: string): Promise<GitTree> {
  const data = await git('Cannot read the target Git tree.', 'ls-tree', '-r', '-t', '-z', sha)
  const regularFiles = new Map<string, string>()
  let hasManifest = false
  for (const record of nulRecords(data)) {
    const tab = record.indexOf(9)
    const [mode, type, objectId] = record.subarray(0, tab).toString('ascii').split(' ')
    if (tab < 0 || !gitSha.test(objectId)) throw new Error('Invalid entry in the target Git tree.')
    let path: string
    try {
      path = utf8.decode(record.subarray(tab + 1))
    } catch {
      continue // History still carries non-UTF-8 paths in the server's /hex/ form.
    }
    if (path === '.kb.yaml') hasManifest = true
    if (type === 'blob' && (mode === '100644' || mode === '100755')) regularFiles.set(path, objectId)
  }
  return {
    regularFiles,
    hasManifest,
    readBlob: objectId => git('Cannot read a committed Git blob.', 'cat-file', 'blob', objectId),
  }
}

export async function withGitSnapshot<T>(
  cwd: string, rawEnv: NodeJS.ProcessEnv, ref: string, use: (snapshot: GitSnapshot) => Promise<T>,
): Promise<T> {
  const env = gitEnvironment(rawEnv)
  const source = gitIn(cwd, env)
  const version = /^git version (\d+)\.(\d+)/.exec((await source('Cannot find Git on PATH.', '--version')).toString('ascii'))
  const major = Number(version?.[1])
  const minor = Number(version?.[2])
  if (!version || major < 2 || (major === 2 && minor < 38)) throw new Error('kb-cli sync requires Git 2.38 or later.')
  const shallow = await source('Cannot inspect Git history.', 'rev-parse', '--is-shallow-repository')
  if (shallow.toString('ascii').trim() === 'true') {
    throw new Error('Cannot sync a shallow Git repository. Use a checkout with complete history (fetch-depth: 0 in CI).')
  }
  const refError = 'Cannot resolve the target Git commit. Check --ref or create the configured default branch locally.'
  const refObject = (await source(refError, 'rev-parse', '--verify', '--end-of-options', ref)).toString('ascii').trim()
  if (!gitSha.test(refObject)) throw new Error(refError)
  const objectError = 'Cannot locate the Git object database.'
  const objectDirectory = (await source(objectError, 'rev-parse', '--path-format=absolute', '--git-path', 'objects'))
    .toString('utf8').replace(/\n$/, '')
  const objectFormat = (await source(objectError, 'rev-parse', '--show-object-format')).toString('ascii').trim()
  if (!isAbsolute(objectDirectory) || !['sha1', 'sha256'].includes(objectFormat)) throw new Error(objectError)

  // Use only the source object database. The temporary metadata has no index,
  // info/attributes, hooks, replace refs, diff drivers or promisor remotes.
  const scratch = await mkdtemp(join(tmpdir(), 'kb-cli-git-'))
  try {
    await gitIn(scratch, env)('Cannot prepare Git object inspection.', 'init', '--bare', '--template=', '--object-format=' + objectFormat)
    const git = gitIn(scratch, { ...env, GIT_OBJECT_DIRECTORY: objectDirectory })
    const sha = (await git(refError, 'rev-parse', '--verify', refObject + '^{commit}')).toString('ascii').trim()
    if (!gitSha.test(sha)) throw new Error(refError)
    return await use({ sha, git, pinnedAttributes: major > 2 || minor >= 41, readTree: () => readTree(git, sha) })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
