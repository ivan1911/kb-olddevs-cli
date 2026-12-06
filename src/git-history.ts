import { devNull } from 'node:os'
import { posix } from 'node:path'
import { gitSha, nulRecords, utf8, type GitSnapshot } from './git.js'

interface Counts {
  additions: number
  deletions: number
}

type ChangeType = 'A' | 'M' | 'D' | 'R'
interface CommitFile extends Counts {
  path: string
  old_path: string | null
  change_type: ChangeType
  language: string | null
}

interface Commit {
  sha: string
  parents: string[]
  author_name: string
  author_email: string
  committed_at: string
  message: string
  files: CommitFile[]
  stats: Counts & { files: number }
}

const languages = new Map(Object.entries({
  '.c': 'c', '.cpp': 'cpp', '.cs': 'csharp', '.css': 'css', '.go': 'go', '.h': 'c',
  '.html': 'html', '.java': 'java', '.js': 'javascript', '.jsx': 'javascript', '.json': 'json',
  '.kt': 'kotlin', '.md': 'markdown', '.py': 'python', '.rb': 'ruby', '.rs': 'rust',
  '.sh': 'shell', '.sql': 'sql', '.swift': 'swift', '.toml': 'toml', '.ts': 'typescript',
  '.tsx': 'typescript', '.yml': 'yaml', '.yaml': 'yaml',
}))

function gitPath(raw: Buffer) {
  if (raw.length === 0) throw new Error('Missing Git diff path.')
  try {
    return utf8.decode(raw)
  } catch {
    return '/hex/' + raw.toString('hex')
  }
}

function diffKey(path: Buffer, oldPath?: Buffer) {
  return (oldPath?.toString('hex') ?? '') + ':' + path.toString('hex')
}

function parseNumstat(data: Buffer) {
  const stats = new Map<string, Counts>()
  const records = nulRecords(data).values()
  for (const record of records) {
    const first = record.indexOf(9)
    const second = record.indexOf(9, first + 1)
    const added = record.subarray(0, first).toString('ascii')
    const deleted = record.subarray(first + 1, second).toString('ascii')
    if (first < 1 || second < 0 || !/^(?:\d+\t\d+|-\t-)$/.test(added + '\t' + deleted)) {
      throw new Error('Invalid Git diff statistics.')
    }
    const isRename = record.length === second + 1
    const oldPath = isRename ? records.next().value : undefined
    const path = isRename ? records.next().value : record.subarray(second + 1)
    if (!path?.length || (isRename && !oldPath?.length)) throw new Error('Invalid Git diff path.')
    const counts = added === '-' ? { additions: 0, deletions: 0 } : { additions: Number(added), deletions: Number(deleted) }
    stats.set(diffKey(path, oldPath), counts)
  }
  return stats
}

function parseFiles(numstat: Buffer, statuses: Buffer): CommitFile[] {
  const stats = parseNumstat(numstat)
  const files: CommitFile[] = []
  const records = nulRecords(statuses).values()
  for (const status of records) {
    const raw = status.toString('ascii')
    if (!/^(?:[ADT]|[MR][0-9]{0,3})$/.test(raw)) throw new Error('Invalid Git diff status.')
    const change = (raw[0] === 'T' ? 'M' : raw[0]) as ChangeType
    const oldPath = change === 'R' ? records.next().value : undefined
    const path = records.next().value
    if (!path?.length || (change === 'R' && !oldPath?.length)) throw new Error('Invalid Git diff path.')
    const key = diffKey(path, oldPath)
    const counts = stats.get(key)
    if (!counts) throw new Error('Missing Git diff statistics.')
    stats.delete(key)
    files.push({ ...counts, path: gitPath(path), old_path: oldPath ? gitPath(oldPath) : null, change_type: change,
      language: languages.get(posix.extname(path.toString('utf8')).toLowerCase()) ?? null })
  }
  if (stats.size) throw new Error('Unexpected Git diff statistics.')
  return files
}

async function readCommit(snapshot: GitSnapshot, sha: string): Promise<Commit> {
  const error = 'Cannot read committed Git history for ' + sha + '.'
  const { git, pinnedAttributes } = snapshot
  try {
    // Git recodes commit messages from their declared encoding to UTF-8.
    const raw = await git(error, 'show', '-s', '--no-notes', '--encoding=UTF-8', '--format=format:%P%x00%an%x00%ae%x00%cI%x00%B', sha, '--')
    const [parentList, author_name, author_email, committed_at, message, ...unexpected] = utf8.decode(raw).split('\0')
    const parents = parentList ? parentList.split(' ') : []
    if (message === undefined || unexpected.length || parents.some(parent => !gitSha.test(parent)) || !Number.isFinite(Date.parse(committed_at))) {
      throw new Error(error)
    }
    const revisions = parents.length ? [parents[0], sha] : ['--root', sha]
    const diff = [
      ...(pinnedAttributes ? ['--attr-source=' + sha] : []), '-c', 'core.attributesfile=' + devNull,
      'diff-tree', '--no-commit-id', '-r', '-z', '--find-renames=50%', '-l0', '--diff-algorithm=myers',
      '--no-ext-diff', '--no-textconv', '--no-relative', '--ignore-submodules=none',
    ]
    const counts = await git(error, ...diff, '--numstat', ...revisions, '--')
    const statuses = await git(error, ...diff, '--name-status', ...revisions, '--')
    const files = parseFiles(counts, statuses)
    const stats = { files: files.length, additions: 0, deletions: 0 }
    for (const file of files) {
      stats.additions += file.additions
      stats.deletions += file.deletions
    }
    return { sha, parents, author_name, author_email, committed_at, message, files, stats }
  } catch {
    throw new Error(error)
  }
}

export async function readCommitDelta(snapshot: GitSnapshot, indexed: string[]) {
  const error = 'Cannot walk the target Git history. Check that the local checkout has complete history.'
  const raw = await snapshot.git(error, 'rev-list', '--topo-order', '--reverse', snapshot.sha, '--')
  const reachable = raw.toString('ascii').trim().split('\n')
  const reachableSet = new Set(reachable)
  if (!reachableSet.has(snapshot.sha) || reachable.some(sha => !gitSha.test(sha))) throw new Error(error)
  const known = new Set(indexed)
  const commits = []
  for (const sha of reachable) {
    if (!known.has(sha)) commits.push(await readCommit(snapshot, sha))
  }
  return { commits, removed_shas: [...known].filter(sha => !reachableSet.has(sha)) }
}
