import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { runCli } from '../src/cli.js'

let home: string
let checkout: string
let env: NodeJS.ProcessEnv
let calls: string[]
let posted: unknown[]
let projects: { slug: string }[]
let repositories: { slug: string, sync_mode: string }[]
let scope: string
let stopServer: () => Promise<void>

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'kb-init-'))
  checkout = join(home, 'checkout')
  await mkdir(checkout)
  calls = []
  posted = []
  projects = [{ slug: 'product' }]
  repositories = [{ slug: 'docs', sync_mode: 'push' }, { slug: 'legacy', sync_mode: 'pull' }]
  scope = 'write'
  const credential = randomUUID()
  const server = createServer(async (request, response) => {
    const route = request.method + ' ' + request.url
    calls.push(route)
    if (request.headers.authorization !== 'Bearer ' + credential) {
      response.writeHead(401).end()
      return
    }
    if (route === 'GET /actor/me') {
      response.end(JSON.stringify({ id: 'actor', actor_name: 'Ada', actor_type: 'human', scope }))
    } else if (route === 'GET /projects') {
      response.end(JSON.stringify(projects))
    } else if (scope === 'admin' && ['POST /projects', 'POST /projects/product/repositories'].includes(route)) {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      posted.push(body)
      response.writeHead(201).end(JSON.stringify(body))
    } else if (route === 'GET /projects/product/repositories') {
      response.end(JSON.stringify(repositories))
    } else {
      response.writeHead(404).end()
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener')
  env = { XDG_CONFIG_HOME: home, KB_API_URL: 'http://127.0.0.1:' + address.port, KB_TOKEN: credential }
  stopServer = () => new Promise<void>(resolve => server.close(() => resolve()))
})

afterEach(async () => {
  await stopServer()
  await rm(home, { recursive: true, force: true })
})

async function invoke(args: string[], cwd = checkout, extra: Parameters<typeof runCli>[1] = {}) {
  let output = ''
  let error = ''
  const status = await runCli(args, {
    cwd, env, interactive: false, stdout: line => { output += line }, stderr: line => { error += line }, ...extra,
  })
  return { status, output, error }
}

it('explains that init requires a Git checkout before contacting the Contour', async () => {
  const result = await invoke(['init'])
  expect(result.status).toBe(1)
  expect(result.error).toMatch(/inside a Git checkout/i)
  expect(calls).toEqual([])
})

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

it('rejects a read Actor before loading the catalog or writing a binding', async () => {
  git('init')
  scope = 'read'
  const result = await invoke(['init'])
  expect(result.status).toBe(1)
  expect(result.error).toMatch(/write scope/i)
  expect(calls).toEqual(['GET /actor/me'])
  await expect(readFile(join(checkout, '.git', 'kb-cli.json'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('binds an existing push Repository from a linked checkout without touching tracked files or git status', async () => {
  git('init')
  await writeFile(join(checkout, '.kb.yaml'), 'include: ["docs/*.md"]\n')
  git('add', '.kb.yaml')
  git('-c', 'user.email=test@example.org', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture')
  const linked = join(home, 'linked checkout')
  git('worktree', 'add', '--detach', linked)
  expect((await invoke(['login', '--profile', 'work'])).status).toBe(0)
  delete env.KB_API_URL
  delete env.KB_TOKEN
  const result = await invoke(['init', '--profile', 'work', '--project', 'product', '--repository', 'docs'], linked)
  expect(result).toMatchObject({ status: 0, error: '' })
  expect(JSON.parse(await readFile(join(checkout, '.git', 'kb-cli.json'), 'utf8'))).toEqual({
    profile: 'work', project: 'product', repository: 'docs',
  })
  expect(git('status', '--porcelain')).toBe('')
  expect(git('-C', linked, 'status', '--porcelain')).toBe('')
  expect(calls.slice(-3)).toEqual(['GET /actor/me', 'GET /projects', 'GET /projects/product/repositories'])
})

it('shows the shared binding separately from the active Contour and honours flags and environment before the binding', async () => {
  git('init')
  for (const profile of ['personal', 'team']) {
    expect((await invoke(['login', '--profile', profile, ...(profile === 'personal' ? ['--default'] : [])])).status).toBe(0)
  }
  delete env.KB_TOKEN
  delete env.KB_API_URL
  const binding = { profile: 'team', project: 'product', repository: 'docs' }
  const bound = await invoke(['init', '--profile', 'team', '--project', 'product', '--repository', 'docs'])
  expect(bound.status).toBe(0)
  const nested = join(checkout, 'nested')
  await mkdir(nested)
  const identity = async (...flags: string[]) => {
    const result = await invoke(['whoami', '--json', ...flags], nested)
    expect(result.status).toBe(0)
    return JSON.parse(result.output)
  }
  expect(await identity()).toMatchObject({ profile: 'team', binding })
  env.KB_PROFILE = 'personal'
  expect(await identity()).toMatchObject({ profile: 'personal', binding })
  expect(await identity('--profile', 'team')).toMatchObject({ profile: 'team', binding })
  const text = await invoke(['whoami'])
  for (const value of ['team', 'product', 'docs']) expect(text.output).toContain(value)
})

it('keeps init and whoami in the current checkout without passing credentials or Git overrides to Git', async () => {
  const foreignCheckout = join(home, 'another checkout')
  git('init')
  git('init', foreignCheckout)
  const foreignBinding = join(foreignCheckout, '.git', 'kb-cli.json')
  const foreignContents = JSON.stringify({ profile: 'env', project: 'another', repository: 'another' })
  await writeFile(foreignBinding, foreignContents)

  const bin = join(home, 'bin')
  const log = join(home, 'git.log')
  await mkdir(bin)
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  await writeFile(join(bin, 'git'), `#!/bin/sh
[ -z "$KB_TOKEN$GIT_DIR$GIT_WORK_TREE$GIT_CONFIG_COUNT$GIT_CONFIG_KEY_0$GIT_CONFIG_VALUE_0" ] || exit 65
printf 'isolated\\n' >> "$KB_TEST_GIT_LOG"
exec "$KB_TEST_GIT_REAL" "$@"
`, { mode: 0o700 })
  Object.assign(env, {
    PATH: bin + delimiter + process.env.PATH,
    KB_TEST_GIT_LOG: log,
    KB_TEST_GIT_REAL: realGit,
    GIT_DIR: join(foreignCheckout, '.git'),
    GIT_WORK_TREE: foreignCheckout,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.bare',
    GIT_CONFIG_VALUE_0: 'true',
  })

  const binding = { profile: 'env', project: 'product', repository: 'docs' }
  const result = await invoke(['init', '--project', binding.project, '--repository', binding.repository])
  expect(result).toMatchObject({ status: 0, error: '' })
  expect(JSON.parse(await readFile(join(checkout, '.git', 'kb-cli.json'), 'utf8'))).toEqual(binding)
  expect(await readFile(foreignBinding, 'utf8')).toBe(foreignContents)
  expect(await readFile(log, 'utf8')).toBe('isolated\n')

  const identity = await invoke(['whoami', '--json'])
  expect(identity).toMatchObject({ status: 0, error: '' })
  expect(JSON.parse(identity.output)).toMatchObject({ binding })
  expect(await readFile(log, 'utf8')).toBe('isolated\nisolated\n')
})

it('lets a write Actor choose among profiles and existing push Repositories', async () => {
  git('init')
  for (const name of ['office', 'team']) {
    expect((await invoke(['login', '--profile', name])).status).toBe(0)
  }
  delete env.KB_API_URL
  delete env.KB_TOKEN
  const choices: string[][] = []
  const result = await invoke(['init'], checkout, { interactive: true, prompts: {
    async select(_message: string, options: string[]) {
      choices.push(options)
      return options.at(-1)!
    },
  } })
  expect(result.status).toBe(0)
  expect(choices).toEqual([['office', 'team'], ['product'], ['docs']])
  expect(JSON.parse(await readFile(join(checkout, '.git', 'kb-cli.json'), 'utf8'))).toEqual({
    profile: 'team', project: 'product', repository: 'docs',
  })
})

it.each([
  { credentials: 'both flags', urlFlag: true, tokenFlag: true, environmentProfile: 'unknown' },
  { credentials: 'URL flag and environment token', urlFlag: true, tokenFlag: false },
  { credentials: 'environment URL and token flag', urlFlag: false, tokenFlag: true },
])('binds with $credentials without prompting for a saved profile', async ({ urlFlag, tokenFlag, environmentProfile }) => {
  git('init')
  for (const profile of ['office', 'team']) {
    expect((await invoke(['login', '--profile', profile])).status).toBe(0)
  }
  const credentials: NodeJS.ProcessEnv = { ...env, KB_PROFILE: environmentProfile }
  const flags = ['init', '--project', 'product', '--repository', 'docs']
  if (urlFlag) {
    flags.push('--api-url', env.KB_API_URL!)
    delete credentials.KB_API_URL
  }
  if (tokenFlag) {
    flags.push('--token', env.KB_TOKEN!)
    delete credentials.KB_TOKEN
  }
  const result = await invoke(flags, checkout, { env: credentials, interactive: true, prompts: {
    async select() { throw new Error('Unexpected profile prompt') },
  } })

  expect(result).toMatchObject({ status: 0, error: '' })
  expect(JSON.parse(await readFile(join(checkout, '.git', 'kb-cli.json'), 'utf8'))).toEqual({
    profile: 'env', project: 'product', repository: 'docs',
  })
})

it('honours the environment URL before an interactive default and requires its token', async () => {
  git('init')
  expect((await invoke(['login', '--profile', 'work', '--default'])).status).toBe(0)
  calls = []
  env.KB_API_URL += '/other-contour'
  delete env.KB_TOKEN
  const result = await invoke(['init', '--project', 'product', '--repository', 'docs'], checkout, { interactive: true })

  expect(result).toMatchObject({ status: 1, error: expect.stringMatching(/Set KB_TOKEN or --token for the selected API URL/) })
  expect(calls).toEqual([])
})

it('gives write Actors the administrator command when the required catalog entries are missing', async () => {
  git('init')
  projects = []
  const flags = ['init', '--project', 'product', '--repository', 'legacy']
  expect((await invoke(flags)).error).toMatch(/kb admin create-project.*--key-prefix/)
  projects = [{ slug: 'product' }]
  repositories = [{ slug: 'legacy', sync_mode: 'pull' }]
  const result = await invoke(flags)
  expect(result.status).toBe(1)
  expect(result.error).toMatch(/kb admin create-repository product .*--sync-mode push/)
  await expect(readFile(join(checkout, '.git', 'kb-cli.json'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('lets an admin create a Project and register its push Repository inline', async () => {
  git('init')
  scope = 'admin'
  projects = [{ slug: 'another' }]
  repositories = []
  const fields: Record<string, string> = {
    'Project slug': 'product', 'Project name': 'Product', 'Project key prefix': 'PRO',
    'Repository slug': 'docs', 'Default branch': 'trunk',
  }
  const result = await invoke(['init'], checkout, { interactive: true, prompts: {
    async select(_message, choices) {
      const choice = choices.find(value => /create|register/i.test(value))
      if (!choice) throw new Error('Missing creation choice')
      return choice
    },
    async text(message) { return fields[message] },
  } })
  expect(result).toMatchObject({ status: 0, error: '' })
  expect(posted).toEqual([
    { slug: 'product', name: 'Product', key_prefix: 'PRO' },
    { slug: 'docs', default_branch: 'trunk', sync_mode: 'push' },
  ])
  expect(JSON.parse(await readFile(join(checkout, '.git', 'kb-cli.json'), 'utf8'))).toEqual({
    profile: 'env', project: 'product', repository: 'docs',
  })
})
