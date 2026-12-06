import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface Profile {
  apiUrl: string
  token: string
}

interface Config {
  defaultProfile: string | null
  profiles: Record<string, Profile>
}

function directory(env: NodeJS.ProcessEnv) {
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'kb-cli')
}

export function normalizeApiUrl(input: string) {
  const url = URL.canParse(input) ? new URL(input) : undefined
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Enter an HTTP(S) API URL without credentials, query parameters or a fragment.')
  }
  return url.href.replace(/\/+$/, '')
}

function isProfile(value: unknown): value is Profile {
  const profile = value as Partial<Profile> | null
  return typeof profile?.apiUrl === 'string' && typeof profile.token === 'string'
}

function isConfig(value: unknown): value is Config {
  const config = value as Partial<Config> | null
  return typeof config?.profiles === 'object' && !!config.profiles && !Array.isArray(config.profiles) &&
    (config.defaultProfile === null || typeof config.defaultProfile === 'string') &&
    Object.values(config.profiles).every(isProfile)
}

export async function readConfig(env: NodeJS.ProcessEnv): Promise<Config> {
  let raw: string
  try {
    raw = await readFile(join(directory(env), 'config.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { defaultProfile: null, profiles: {} }
    throw new Error('Cannot read kb-cli/config.json.')
  }
  try {
    const data = JSON.parse(raw)
    if (!isConfig(data)) throw new Error()
    return data
  } catch {
    throw new Error('Invalid kb-cli/config.json.')
  }
}

export async function saveProfile(env: NodeJS.ProcessEnv, name: string, profile: Profile, makeDefault: boolean) {
  const dir = directory(env)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
  // Exclusive staging serializes read-modify-write across concurrent login processes.
  const staging = join(dir, 'config.pending')
  const file = await open(staging, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') {
      throw new Error('Config update in progress. Retry login. If the previous login was interrupted, remove kb-cli/config.pending.')
    }
    throw error
  })
  let published = false
  try {
    const config = await readConfig(env)
    config.profiles = { ...config.profiles, [name]: profile }
    if (makeDefault) config.defaultProfile = name
    await file.writeFile(JSON.stringify(config, null, 2) + '\n')
    await file.close()
    await rename(staging, join(dir, 'config.json'))
    published = true
  } finally {
    if (!published) {
      await file.close()
      await rm(staging, { force: true })
    }
  }
}

export interface AuthOptions {
  apiUrl?: string
  token?: string
  profile?: string
}

// Name of the profile used when credentials come only from --api-url/--token or KB_API_URL/KB_TOKEN
// and no saved profile is involved (also what `kb-cli init` binds in that case).
const ENV_PROFILE = 'env'

/**
 * Resolution order:
 * 1. `--api-url` + `--token` without `--profile`: used as is, no config is read.
 * 2. No profile name (`--profile`, then `KB_PROFILE`) and both URL and token known: used as is.
 *    Without `--profile` the URL and token come from the flags, then `KB_API_URL` / `KB_TOKEN`;
 *    with `--profile` only the flags count, the environment is ignored.
 * 3. Otherwise the profile is looked up in the saved config. The name is chosen as follows:
 *    - `--profile` / `KB_PROFILE` always wins.
 *    - Without it, when a `chooseProfile` callback is given and more than one profile is saved, the
 *      interactive choice is used. It overrides `boundProfile`, which is only the prompt's initial
 *      value (falling back to `config.defaultProfile`).
 *    - Without it, when a `chooseProfile` callback is given and exactly one profile is saved,
 *      `boundProfile` is used if set, otherwise that single profile, and in both cases before
 *      `config.defaultProfile`.
 *    - Without a callback, `boundProfile`, then `config.defaultProfile`.
 *    A name that is not saved is an error; a binding to `env` with no saved profile of that name
 *    requires `KB_API_URL` and `KB_TOKEN`.
 * A URL or token given explicitly overrides the saved profile's value; a flag or environment URL that
 * differs from the saved one without an explicit token is rejected, so the saved token never goes to
 * another server.
 */
export async function resolveProfile(
  options: AuthOptions,
  env: NodeJS.ProcessEnv,
  boundProfile?: string,
  chooseProfile?: (names: string[], initial?: string) => Promise<string>,
): Promise<Profile & { name: string }> {
  const cliProfile = options.profile !== undefined
  if (!cliProfile && options.apiUrl && options.token) {
    return { name: ENV_PROFILE, apiUrl: normalizeApiUrl(options.apiUrl), token: options.token }
  }

  const requested = options.profile ?? env.KB_PROFILE
  const explicitUrl = options.apiUrl ?? (cliProfile ? undefined : env.KB_API_URL)
  const explicitToken = options.token ?? (cliProfile ? undefined : env.KB_TOKEN)
  if (!requested && explicitUrl && explicitToken) {
    return { name: ENV_PROFILE, apiUrl: normalizeApiUrl(explicitUrl), token: explicitToken }
  }

  let config = await readConfig(env)
  let fallbackProfile = boundProfile
  if (chooseProfile && !cliProfile && !requested) {
    const names = Object.keys(config.profiles)
    if (names.length > 1) {
      fallbackProfile = await chooseProfile(names, boundProfile ?? config.defaultProfile ?? undefined)
      // Login can update the selected profile while the prompt is open, so read the config again.
      config = await readConfig(env)
    } else {
      fallbackProfile ??= names[0]
    }
  }
  const name = requested ?? fallbackProfile ?? config.defaultProfile
  const saved = name && Object.hasOwn(config.profiles, name) ? config.profiles[name] : undefined
  // A binding to ENV_PROFILE has no saved profile: its credentials must come from the environment.
  if (!requested && fallbackProfile === ENV_PROFILE && !saved) throw new Error('Set KB_API_URL and KB_TOKEN for this binding.')
  if ((requested || fallbackProfile) && !saved) throw new Error('Unknown Contour profile. Use kb-cli login to save it.')
  const url = explicitUrl ?? saved?.apiUrl
  const token = explicitToken ?? saved?.token
  if (!url || !token) throw new Error('Set KB_API_URL and KB_TOKEN or run kb-cli login.')
  const apiUrl = normalizeApiUrl(url)
  if (!explicitToken && saved && apiUrl !== normalizeApiUrl(saved.apiUrl)) {
    const tokenOption = cliProfile ? '--token' : 'KB_TOKEN or --token'
    throw new Error('Set ' + tokenOption + ' for the selected API URL.')
  }
  return { name: name ?? ENV_PROFILE, apiUrl, token }
}
