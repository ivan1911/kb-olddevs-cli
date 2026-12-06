import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { runCli } from '../src/cli.js'

const actor = { id: 'actor-1', actor_name: 'Ada', actor_type: 'human', scope: 'write' }
const secret = 'fixture-credential'
let home: string
let url: string
let configFile: string
let stopServer: () => Promise<void>
let output: string[]
let errors: string[]
let env: NodeJS.ProcessEnv

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'kb-cli-'))
  env = { XDG_CONFIG_HOME: home }
  configFile = join(home, 'kb-cli', 'config.json')
  output = []
  errors = []
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/kb/actor/me') {
      res.writeHead(404).end()
    } else if (req.headers.authorization !== 'Bearer ' + secret) {
      res.writeHead(401).end(req.headers.authorization)
    } else {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ...actor, model: null, session_id: null }))
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener')
  url = 'http://127.0.0.1:' + address.port + '/kb'
  stopServer = async () => {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

afterEach(async () => {
  await stopServer()
  await rm(home, { recursive: true, force: true })
})

function invoke(args: string[], overrides: Partial<NonNullable<Parameters<typeof runCli>[1]>> = {}) {
  return runCli(args, {
    cwd: home, env, interactive: false, stdout: line => output.push(line), stderr: line => errors.push(line),
    ...overrides,
  })
}

it('validates a piped token against the Contour and saves a private default profile', async () => {
  const args = ['login', '--api-url', url + '///', '--token-stdin', '--profile', 'work', '--default']
  expect(await invoke(args, { readToken: async () => secret + '\n' })).toBe(0)
  expect(JSON.parse(await readFile(configFile, 'utf8'))).toEqual({
    defaultProfile: 'work', profiles: { work: { apiUrl: url, token: secret } },
  })
  if (process.platform !== 'win32') {
    expect((await stat(join(home, 'kb-cli'))).mode & 0o777).toBe(0o700)
    expect((await stat(configFile)).mode & 0o777).toBe(0o600)
  }
  expect([...output, ...errors].join('')).not.toContain(secret)
})

it('adds a Contour using interactive URL, masked token, name and default prompts', async () => {
  await invoke(['login', '--api-url', url, '--token-stdin', '--profile', 'home'], { readToken: async () => secret })
  const questions: string[] = []
  const result = await invoke(['login'], {
    interactive: true,
    prompts: {
      async text(message, fallback) {
        questions.push(message)
        return fallback === 'default' ? 'office' : url
      },
      async password(message) { questions.push(message); return secret },
      async confirm(message) { questions.push(message); return true },
    },
  })
  expect(result).toBe(0)
  expect(questions).toEqual(['Contour API URL', 'Actor token', 'Profile name', 'Use as the default profile?'])
  const config = JSON.parse(await readFile(configFile, 'utf8'))
  expect(Object.keys(config.profiles).sort()).toEqual(['home', 'office'])
  expect(config.defaultProfile).toBe('office')
  expect([...errors, ...output].join('')).not.toContain(secret)
})

it('shows the default profile and Actor, with flags taking precedence over environment settings', async () => {
  env.KB_TOKEN = secret
  await invoke(['login', '--api-url', url, '--profile', 'work', '--default'])
  delete env.KB_TOKEN
  output = []
  expect(await invoke(['whoami', '--json'])).toBe(0)
  expect(JSON.parse(output.join(''))).toEqual({ profile: 'work', api_url: url, ...actor })

  env.KB_API_URL = 'http://invalid.invalid'
  env.KB_TOKEN = 'other-credential'
  env.KB_PROFILE = 'other'
  output = []
  expect(await invoke(['whoami', '--api-url', url, '--token', secret, '--profile', 'work'])).toBe(0)
  for (const value of ['work', url, actor.id, actor.actor_name, actor.actor_type, actor.scope]) {
    expect(output.join('')).toContain(value)
  }
  expect([...output, ...errors].join('')).not.toContain(secret)
})

it('authenticates from CI environment variables without creating a config file', async () => {
  Object.assign(env, { KB_API_URL: url, KB_TOKEN: secret })
  expect(await invoke(['whoami', '--json'])).toBe(0)
  expect(JSON.parse(output.join(''))).toEqual({ profile: 'env', api_url: url, ...actor })
  await expect(stat(configFile)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each([
  { fields: 'URL only', token: undefined },
  { fields: 'URL and token', token: 'other-credential' },
])('uses an explicit profile ahead of environment credentials ($fields)', async ({ token }) => {
  expect(await invoke(['login', '--api-url', url, '--profile', 'work', '--token-stdin'], {
    readToken: async () => secret,
  })).toBe(0)
  output = []

  expect(await invoke(['whoami', '--profile', 'work', '--json'], {
    env: { ...env, KB_API_URL: url + '/other-contour', KB_TOKEN: token },
  })).toBe(0)
  expect(JSON.parse(output.join(''))).toEqual({ profile: 'work', api_url: url, ...actor })
})

it('uses explicit URL and token flags ahead of an unknown environment profile', async () => {
  env.KB_PROFILE = 'unknown'
  expect(await invoke(['whoami', '--api-url', url, '--token', secret, '--json'])).toBe(0)
  expect(JSON.parse(output.join(''))).toEqual({ profile: 'env', api_url: url, ...actor })
})

it('requires a new token when an explicit profile URL points to a different Contour', async () => {
  expect(await invoke(['login', '--api-url', url, '--profile', 'work', '--token-stdin'], {
    readToken: async () => secret,
  })).toBe(0)
  output = []

  expect(await invoke(['whoami', '--profile', 'work', '--api-url', url + '/other-contour'], {
    env: { ...env, KB_API_URL: url + '/other-contour', KB_TOKEN: 'other-credential' },
  })).toBe(1)
  expect(errors.join('')).toMatch(/Set --token for the selected API URL/)
  expect(output).toEqual([])
})

it('preserves the working profile after a rejected token, a network failure or missing input', async () => {
  env.KB_TOKEN = secret
  const login = ['login', '--api-url', url, '--profile', 'work']
  expect(await invoke(login)).toBe(0)
  const previousConfig = await readFile(configFile, 'utf8')

  env.KB_TOKEN = 'rejected-fixture'
  expect(await invoke(login)).toBe(1)
  expect(errors.at(-1)).toContain('401')
  await stopServer()
  expect(await invoke(login)).toBe(1)
  expect(errors.at(-1)).toMatch(/network|reach/i)
  delete env.KB_TOKEN
  expect(await invoke(login)).toBe(1)
  expect(errors.at(-1)).toContain('--token-stdin')
  expect(await readFile(configFile, 'utf8')).toBe(previousConfig)
  const transcript = [...output, ...errors].join('')
  expect(transcript).not.toContain('rejected-fixture')
  expect(transcript).not.toContain(secret)
})

it('honours the choice to leave the first interactive profile non-default', async () => {
  Object.assign(env, { KB_TOKEN: secret, KB_API_URL: url, KB_PROFILE: 'work' })
  expect(await invoke(['login'], { interactive: true, prompts: {
    async text() { throw new Error('Unexpected prompt') },
    async password() { throw new Error('Unexpected prompt') },
    async confirm() { return false },
  } })).toBe(0)
  delete env.KB_TOKEN
  delete env.KB_API_URL
  output = []
  expect(await invoke(['whoami', '--json'])).toBe(0)
  expect(JSON.parse(output.join('')).profile).toBe('work')
  delete env.KB_PROFILE
  expect(await invoke(['whoami'])).toBe(1)
})
