import { getActor } from './actor.js'
import { requestJson } from './api.js'
import { saveBinding } from './binding.js'
import { isSlug, resolveCheckout, type Source } from './checkout.js'
import type { Prompts } from './prompts.js'
import type { AuthOptions, Profile } from './config.js'

interface CatalogEntry {
  slug: string
  sync_mode?: string
}

async function listCatalog(profile: Profile, path: string): Promise<CatalogEntry[]> {
  const result = await requestJson(profile, path)
  if (!Array.isArray(result) || !result.every(entry => isSlug(entry?.slug))) {
    throw new Error('Invalid catalog response.')
  }
  return result
}

interface InitRuntime {
  cwd: string
  env: NodeJS.ProcessEnv
  stdout: (text: string) => void
  interactive: boolean
  prompts: Prompts
}

interface CatalogChoice {
  label: 'Project' | 'Repository'
  slugs: string[]
  resolved?: { slug: string, source: Source }
  adminCommand: string
  create?: () => Promise<string>
}

async function choose(choice: CatalogChoice, io: InitRuntime) {
  const { label, resolved, slugs, create } = choice
  // A value from the binding is only the prompt's initial choice; a flag or environment value is final.
  const explicit = resolved?.source === 'binding' ? undefined : resolved?.slug
  const previous = resolved?.source === 'binding' ? resolved.slug : undefined
  const add = label === 'Project' ? 'Create a Project' : 'Register a push Repository'
  if (explicit === undefined && io.interactive && (slugs.length || create)) {
    const selected = await io.prompts.select(label, create ? [...slugs, add] : slugs,
      previous && slugs.includes(previous) ? previous : undefined)
    if (create && selected === add) return create()
    return selected
  }
  if (!slugs.length) {
    const unavailable = label === 'Project' ? 'No Projects.' : 'No push Repositories.'
    throw new Error(unavailable + ' Ask an administrator to run: ' + choice.adminCommand)
  }
  const selected = explicit ?? previous
  if (!selected || !slugs.includes(selected)) {
    const kind = label === 'Project' ? label : 'push Repository'
    throw new Error('Select an existing ' + kind + ' with --' + label.toLowerCase() + '.')
  }
  return selected
}

async function createEntry(profile: Profile, path: string, data: { slug: string } & Record<string, string>) {
  const entry = await requestJson(profile, path, data) as CatalogEntry | null
  if (!isSlug(entry?.slug) || entry.slug !== data.slug || (data.sync_mode && entry.sync_mode !== data.sync_mode)) {
    throw new Error('Invalid response to catalog creation.')
  }
  return entry.slug
}

export async function init(options: AuthOptions & { project?: string, repository?: string }, io: InitRuntime) {
  const checkout = await resolveCheckout(options, { cwd: io.cwd, env: io.env, command: 'init' },
    io.interactive ? (names, initial) => io.prompts.select('Contour profile', names, initial) : undefined)
  const { commonDir, profile } = checkout
  const actor = await getActor(profile)
  if (!['write', 'admin'].includes(actor.scope)) throw new Error('Binding requires write scope or admin scope.')

  const projects = await listCatalog(profile, '/projects')
  const project = await choose({
    label: 'Project', slugs: projects.map(entry => entry.slug),
    resolved: checkout.project,
    adminCommand: 'kb admin create-project --slug <slug> --key-prefix <PREFIX> --name <name>',
    create: actor.scope === 'admin' ? async () => createEntry(profile, '/projects', {
      slug: (await io.prompts.text('Project slug')).trim(),
      name: (await io.prompts.text('Project name')).trim(),
      key_prefix: (await io.prompts.text('Project key prefix')).trim(),
    }) : undefined,
  }, io)
  const path = '/projects/' + encodeURIComponent(project) + '/repositories'
  const repositories = await listCatalog(profile, path)
  const repository = await choose({
    label: 'Repository', slugs: repositories.filter(entry => entry.sync_mode === 'push').map(entry => entry.slug),
    resolved: checkout.repository,
    adminCommand: 'kb admin create-repository ' + project + ' --slug <slug> --sync-mode push',
    create: actor.scope === 'admin' ? async () => createEntry(profile, path, {
      slug: (await io.prompts.text('Repository slug')).trim(),
      default_branch: (await io.prompts.text('Default branch', 'main')).trim(),
      sync_mode: 'push',
    }) : undefined,
  }, io)
  await saveBinding(commonDir, { profile: profile.name, project, repository })
  io.stdout('Repository bound.\n')
}
