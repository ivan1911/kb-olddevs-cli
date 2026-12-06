import { Command, CommanderError } from 'commander'
import { gitCommonDir, readBinding } from './binding.js'
import { init } from './init.js'
import { sync } from './sync.js'
import { getActor } from './actor.js'
import { normalizeApiUrl, resolveProfile, saveProfile } from './config.js'
import { gitEnvironment } from './git.js'
import { prompts, type Prompts } from './prompts.js'

interface Runtime {
  cwd: string
  prompts: Prompts
  env: NodeJS.ProcessEnv
  interactive: boolean
  readToken: () => Promise<string>
  stdout: (message: string) => void
  stderr: (message: string) => void
}

const terminal: Omit<Runtime, 'cwd'> = {
  prompts,
  env: process.env,
  interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  async readToken() {
    if (process.stdin.isTTY) throw new Error('Pipe a token to --token-stdin.')
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
    return Buffer.concat(chunks).toString('utf8')
  },
  stdout: message => { process.stdout.write(message) },
  stderr: message => { process.stderr.write(message) },
}

export async function runCli(argv: string[], overrides: Partial<Omit<Runtime, 'prompts'>> & { prompts?: Partial<Prompts> } = {}): Promise<number> {
  const io = { cwd: process.cwd(), ...terminal, ...overrides, prompts: { ...prompts, ...overrides.prompts } }
  const program = new Command('kb-cli').exitOverride().configureOutput({
    writeOut: io.stdout, writeErr: io.stderr,
    outputError: (_, write) => write('Invalid command or options. Run kb-cli --help.\n'),
  })
  program.command('login').description('Save a verified Contour profile')
    .option('--api-url <url>', 'Contour API base URL')
    .option('--token-stdin', 'read the Actor token from stdin')
    .option('--profile <name>', 'Contour profile name')
    .option('--default', 'use this profile by default')
    .action(async options => {
      let url = options.apiUrl ?? io.env.KB_API_URL
      let token = options.tokenStdin ? await io.readToken() : io.env.KB_TOKEN
      let name = options.profile ?? io.env.KB_PROFILE
      let makeDefault = options.default
      if (io.interactive) {
        url ??= await io.prompts.text('Contour API URL')
        token ??= await io.prompts.password('Actor token')
        name ??= await io.prompts.text('Profile name', 'default')
        makeDefault ??= await io.prompts.confirm('Use as the default profile?')
      }
      token = token?.trim()
      name = name?.trim()
      if (!url || !token || !name) {
        throw new Error('Login requires --api-url, --profile and either --token-stdin or KB_TOKEN.')
      }
      const profile = { apiUrl: normalizeApiUrl(url), token }
      await getActor(profile)
      await saveProfile(io.env, name, profile, Boolean(makeDefault))
      io.stdout('Contour profile saved.\n')
    })
  program.command('init').description('Bind this Git checkout to a push Repository')
    .option('--profile <name>', 'Contour profile name')
    .option('--api-url <url>', 'Contour API base URL')
    .option('--token <token>', 'Actor token (prefer KB_TOKEN in shell scripts)')
    .option('--project <slug>', 'Project slug')
    .option('--repository <slug>', 'push Repository slug')
    .action(async options => init(options, io))
  program.command('sync').description('Push committed Documents, Document Assets and Git history to a Contour')
    .option('--profile <name>', 'Contour profile name')
    .option('--api-url <url>', 'Contour API base URL')
    .option('--token <token>', 'Actor token (prefer KB_TOKEN in shell scripts)')
    .option('--project <slug>', 'Project slug')
    .option('--repository <slug>', 'push Repository slug')
    .option('--ref <ref>', 'local Git ref to sync')
    .option('--wait', 'wait for indexing')
    .action(async options => sync(options, io))
  program.command('whoami').description('Display the active Contour and Actor')
    .option('--api-url <url>', 'Contour API base URL')
    .option('--token <token>', 'Actor token (prefer KB_TOKEN in shell scripts)')
    .option('--profile <name>', 'Contour profile name')
    .option('--json', 'print JSON')
    .action(async options => {
      const binding = await readBinding(await gitCommonDir(io.cwd, gitEnvironment(io.env)))
      const profile = await resolveProfile(options, io.env, binding?.profile)
      const identity = await getActor(profile)
      const identityFields = { profile: profile.name, api_url: profile.apiUrl, ...identity }
      const text = options.json
        ? JSON.stringify({ ...identityFields, binding })
        : Object.entries({ ...identityFields, ...(binding && {
          'binding.profile': binding.profile, 'binding.project': binding.project, 'binding.repository': binding.repository,
        }) }).map(([key, value]) => key + ': ' + value).join('\n')
      io.stdout(text.replaceAll(profile.token, '[redacted]') + '\n')
    })
  try {
    await program.parseAsync(argv, { from: 'user' })
    return 0
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode
    io.stderr((error instanceof Error ? error.message : 'Command failed.') + '\n')
    return 1
  }
}
