import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const git = promisify(execFile)

export async function gitCommonDir(cwd: string, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    const { stdout } = await git('git', [
      'rev-parse', '--is-inside-work-tree', '--path-format=absolute', '--git-common-dir',
    ], { cwd, env, encoding: 'utf8' })
    if (stdout.startsWith('true\n')) return stdout.slice(5).replace(/\n$/, '')
  } catch (error) {
    // whoami can run without Git or outside a checkout.
    const code = (error as { code?: number | string }).code
    if (Number(code) !== 128 && code !== 'ENOENT') throw new Error('Cannot inspect the Git checkout.')
  }
}

export interface Binding {
  profile: string
  project: string
  repository: string
}

export async function readBinding(commonDir: string | undefined): Promise<Binding | undefined> {
  if (!commonDir) return
  let raw: string
  try {
    raw = await readFile(join(commonDir, 'kb-cli.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Error('Cannot read Git binding kb-cli.json.')
  }
  try {
    const { profile, project, repository } = JSON.parse(raw)
    if (![profile, project, repository].every(field => typeof field === 'string' && field.trim())) throw new Error()
    return { profile, project, repository }
  } catch {
    throw new Error('Invalid Git binding kb-cli.json.')
  }
}

export async function saveBinding(commonDir: string, binding: Binding) {
  const staging = join(commonDir, 'kb-cli-' + randomUUID() + '.tmp')
  try {
    await writeFile(staging, JSON.stringify(binding, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(staging, join(commonDir, 'kb-cli.json'))
  } finally {
    await rm(staging, { force: true })
  }
}
