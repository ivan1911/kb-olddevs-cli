import { readBinding, type Binding } from './binding.js'
import { resolveProfile, type AuthOptions, type Profile } from './config.js'
import { gitCommonDir } from './git.js'

export type Source = 'flag' | 'env' | 'binding'

interface Resolved {
  slug: string
  source: Source
}

export interface CheckoutContext {
  commonDir?: string
  binding?: Binding
  profile: Profile & { name: string }
  project?: Resolved
  repository?: Resolved
}

type CheckoutOptions = AuthOptions & { project?: string, repository?: string }
type ChooseProfile = (names: string[], initial?: string) => Promise<string>

// The one format of a Project or Repository slug, for command input and for catalog responses.
export function isSlug(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]*$/.test(value)
}

function resolveSlug(flag: string | undefined, env: string | undefined, binding: string | undefined): Resolved | undefined {
  if (flag !== undefined) return { slug: flag, source: 'flag' }
  if (env !== undefined) return { slug: env, source: 'env' }
  if (binding !== undefined) return { slug: binding, source: 'binding' }
}

/**
 * Everything a command needs to know about the current Git checkout: the Git directory, the `kb-cli init`
 * binding, the Contour profile (the binding is read first, as it names the preferred profile) and the
 * Project and Repository slugs with the source of each (`--project` / `--repository`, then `KB_PROJECT` /
 * `KB_REPOSITORY`, then the binding). `runtime.env` is the raw environment; Git gets a cleaned copy.
 *
 * Slugs are not validated here: each command reports an invalid one in its own words.
 * `runtime.command` marks a command that requires a checkout; its absence is reported before the profile
 * is resolved.
 */
export async function resolveCheckout(
  options: CheckoutOptions,
  runtime: { cwd: string, env: NodeJS.ProcessEnv, command: 'init' | 'sync' },
  chooseProfile?: ChooseProfile,
): Promise<CheckoutContext & { commonDir: string }>
export async function resolveCheckout(
  options: CheckoutOptions,
  runtime: { cwd: string, env: NodeJS.ProcessEnv },
  chooseProfile?: ChooseProfile,
): Promise<CheckoutContext>
export async function resolveCheckout(
  options: CheckoutOptions,
  runtime: { cwd: string, env: NodeJS.ProcessEnv, command?: 'init' | 'sync' },
  chooseProfile?: ChooseProfile,
): Promise<CheckoutContext> {
  const { env } = runtime
  const commonDir = await gitCommonDir(runtime.cwd, env)
  if (!commonDir && runtime.command) throw new Error(`Run kb-cli ${runtime.command} inside a Git checkout.`)
  const binding = await readBinding(commonDir)
  const profile = await resolveProfile(options, env, binding?.profile, chooseProfile)
  return {
    commonDir, binding, profile,
    project: resolveSlug(options.project, env.KB_PROJECT, binding?.project),
    repository: resolveSlug(options.repository, env.KB_REPOSITORY, binding?.repository),
  }
}
