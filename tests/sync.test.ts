import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { devNull, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { runCli } from '../src/cli.js'

const token = 'contour-token-must-stay-private'
const destination = '/projects/product/repositories/docs'
let home: string
let checkout: string
let env: NodeJS.ProcessEnv
let calls: string[]
let posts: { encoding?: string, etag?: string, body: unknown }[]
let uploads: { url: string, headerPath?: string, queryPath: string | null, contentType?: string, body: Buffer }[]
let storedAssets: string[]
let assetError: { status: number, detail: string, code?: string, rule?: string, nested?: boolean, pathChecked: boolean } | undefined
let indexed: string[]
let requestError: { status: number, detail?: unknown, body?: unknown } | undefined
let responseBody: Record<string, unknown>
let stopServer: () => Promise<void>

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trim()
}

function commit(message: string) {
  git('add', '--all')
  git('commit', '-qm', message)
  return git('rev-parse', 'HEAD')
}

async function invoke(args: string[] = [], cwd = checkout, runtime: Parameters<typeof runCli>[1] = {}) {
  let output = ''
  let error = ''
  const status = await runCli(['sync', ...args], {
    cwd, env, interactive: false, stdout: text => { output += text }, stderr: text => { error += text }, ...runtime,
  })
  return { status, output, error }
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'kb-cli-sync-'))
  checkout = join(home, 'checkout')
  await mkdir(checkout)
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Ada')
  git('config', 'user.email', 'ada@example.org')
  git('config', 'commit.gpgsign', 'false')
  git('config', 'core.autocrlf', 'false')
  calls = []
  posts = []
  uploads = []
  storedAssets = []
  assetError = undefined
  indexed = []
  requestError = undefined
  responseBody = { created: 3, updated: 2, closed: 1, proposals_merged: 1, commits_added: 1, commits_removed: 0, indexing: 'completed' }
  const server = createServer(async (request, response) => {
    calls.push(request.method + ' ' + request.url)
    if (request.headers.authorization !== 'Bearer ' + token) {
      response.writeHead(401).end()
      return
    }
    if (request.url === destination + '/sync-state') {
      if (requestError?.status === 409 && String(requestError.detail).includes('pull sync')) {
        response.writeHead(409).end(JSON.stringify({ detail: requestError.detail }))
        return
      }
      response.setHeader('ETag', '"checkpoint-' + indexed.length + '"')
      response.end(JSON.stringify({ sync_mode: 'push', default_branch: 'main', indexed_commit_shas: indexed, asset_hashes: storedAssets }))
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const encoding = request.headers['content-encoding']
    const body = Buffer.concat(chunks)
    if (request.method === 'PUT' && request.url?.startsWith(destination + '/assets/')) {
      const url = new URL(request.url, 'http://localhost')
      const header = request.headers['x-asset-path']
      uploads.push({ url: url.pathname, headerPath: typeof header === 'string' ? header : undefined,
        queryPath: url.searchParams.get('path'), contentType: request.headers['content-type'], body })
      if (assetError) {
        if (assetError.pathChecked) response.setHeader('X-Asset-Path-Checked', 'true')
        const { status, detail, code, rule, nested } = assetError
        response.writeHead(status).end(JSON.stringify(nested ? { detail: { code, rule, message: detail } } : { detail, code, rule }))
        return
      }
      response.writeHead(201).end()
      return
    }
    const payload = JSON.parse((encoding === 'gzip' ? gunzipSync(body) : body).toString('utf8'))
    posts.push({ encoding, etag: request.headers['if-match'], body: payload })
    if (requestError) {
      response.writeHead(requestError.status).end(JSON.stringify(requestError.body ?? { detail: requestError.detail }))
      return
    }
    response.end(JSON.stringify({ ...responseBody, commit_sha: payload.commit_sha }))
  })
  server.requestTimeout = 2_000
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener')
  env = { ...process.env, XDG_CONFIG_HOME: join(home, 'config'), KB_API_URL: 'http://127.0.0.1:' + address.port,
    KB_TOKEN: token, KB_PROJECT: 'product', KB_REPOSITORY: 'docs' }
  stopServer = () => new Promise<void>(resolve => server.close(() => resolve()))
})

afterEach(async () => {
  await stopServer()
  await rm(home, { recursive: true, force: true })
})

it('syncs committed main Documents from a dirty feature worktree and echoes the sync-state ETag', async () => {
  const manifest = 'include: ["guides/**/*.md"]\nignore_paths: ["guides/skip.md", "guides/[^ab].md", "guides/[[:digit:]].md"]\n'
  await mkdir(join(checkout, 'guides'))
  await writeFile(join(checkout, '.kb.yaml'), manifest)
  await writeFile(join(checkout, 'AGENTS.md'), 'not selected\n')
  await writeFile(join(checkout, 'guides', 'keep.md'), '\uFEFF# Kept\r\n')
  await writeFile(join(checkout, 'guides', 'skip.md'), 'ignored\n')
  await writeFile(join(checkout, 'guides', '.hidden.md'), 'included\n')
  await writeFile(join(checkout, 'guides', 'a.md'), 'ignored by a character class\n')
  await writeFile(join(checkout, 'guides', 'd].md'), 'ignored by a class with a literal bracket\n')
  await writeFile(join(checkout, 'guides', '1.md'), 'not a POSIX character class\n')
  const main = commit('Root commit')
  const worktree = join(home, 'worktree')
  git('worktree', 'add', '-qb', 'feature', worktree)
  await writeFile(join(worktree, 'guides', 'keep.md'), 'feature\n')
  git('-C', worktree, 'add', '--all')
  git('-C', worktree, 'commit', '-qm', 'Feature commit')
  await writeFile(join(worktree, '.kb.yaml'), 'dirty invalid YAML: [\n')
  await writeFile(join(worktree, 'guides', 'keep.md'), 'dirty\n')
  await writeFile(join(checkout, '.git', 'kb-cli.json'), JSON.stringify({ profile: 'env', project: 'product', repository: 'docs' }))
  delete env.KB_PROJECT
  delete env.KB_REPOSITORY
  env.GIT_OBJECT_DIRECTORY = '/missing/foreign-objects'
  env.GIT_CONFIG_COUNT = '1'
  env.GIT_CONFIG_KEY_0 = 'core.attributesfile'
  env.GIT_CONFIG_VALUE_0 = '/missing/foreign-attributes'

  const result = await invoke(['--wait'], worktree)
  expect(result).toMatchObject({ status: 0, error: '' })
  expect(calls).toEqual(['GET ' + destination + '/sync-state', 'POST ' + destination + '/push-sync?wait=true'])
  expect(posts).toEqual([{ encoding: 'gzip', etag: '"checkpoint-0"', body: {
    commit_sha: main,
    manifest_yaml: manifest,
    documents: [
      { path: 'guides/.hidden.md', content: 'included\n' },
      { path: 'guides/1.md', content: 'not a POSIX character class\n' },
      { path: 'guides/keep.md', content: '\uFEFF# Kept\r\n' },
    ],
    assets: [],
    commits: [{ sha: main, parents: [], author_name: 'Ada', author_email: 'ada@example.org',
      committed_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/), message: 'Root commit\n',
      stats: { files: 8, additions: 9, deletions: 0 }, files: expect.arrayContaining([
        { path: 'guides/keep.md', old_path: null, change_type: 'A', additions: 1, deletions: 0 },
      ]) }],
    removed_shas: [],
  } }])
  expect(result.output).toContain(main)
  expect(result.output).toMatch(/Document Proposals merged: 1/)
  expect(result.output).toMatch(/Indexing: completed/)
  expect(result.output).not.toContain(token)
})

it('syncs all Documents matched by the manifest while excluding the manifest itself', async () => {
  const manifest = 'include: ["*"]\nignore_paths: ["ignored.txt"]\n'
  await writeFile(join(checkout, '.kb.yaml'), manifest)
  await writeFile(join(checkout, 'README.MD'), '# Readme\n')
  await writeFile(join(checkout, 'notes.txt'), 'Included text\n')
  await writeFile(join(checkout, 'ignored.txt'), 'Ignored text\n')
  commit('Root')

  expect(await invoke()).toMatchObject({ status: 0, error: '' })
  expect(posts[0].body).toMatchObject({ manifest_yaml: manifest, documents: [
    { path: 'README.MD', content: '# Readme\n' },
    { path: 'notes.txt', content: 'Included text\n' },
  ] })
})

it('syncs only new Commits and removes unreachable SHAs when --ref selects a different history', async () => {
  await mkdir(join(checkout, 'docs'))
  await writeFile(join(checkout, 'docs', 'old\tname.md'), 'first line\nsecond line\n')
  await writeFile(join(checkout, 'docs', 'media.bin'), Buffer.from([0, 1, 2]))
  const root = commit('Root')
  await writeFile(join(checkout, 'docs', 'retired.md'), 'old branch only\n')
  const retired = commit('Retired work')
  git('checkout', '-qb', 'delivery', root)
  git('mv', 'docs/old\tname.md', 'docs/new\tname.md')
  await writeFile(join(checkout, 'docs', 'media.bin'), Buffer.from([0, 4]))
  const release = commit('Release\n\nDetails')
  git('tag', '-a', 'release', '-m', 'Selected release')
  indexed = [root, retired]

  const result = await invoke(['--project', 'product', '--repository', 'docs', '--ref', 'release'], checkout, {
    env: { ...env, KB_PROJECT: 'different-project', KB_REPOSITORY: 'different-repository' },
  })
  expect(result).toMatchObject({ status: 0, error: '' })
  expect(calls.at(-1)).toBe('POST ' + destination + '/push-sync')
  expect(posts[0]).toMatchObject({ etag: '"checkpoint-2"', body: {
    commit_sha: release, manifest_yaml: null,
    documents: [{ path: 'docs/new\tname.md', content: 'first line\nsecond line\n' }],
    commits: [{ sha: release, parents: [root], message: 'Release\n\nDetails\n',
      stats: { files: 2, additions: 0, deletions: 0 }, files: [
        { path: 'docs/media.bin', old_path: null, change_type: 'M', additions: 0, deletions: 0 },
        { path: 'docs/new\tname.md', old_path: 'docs/old\tname.md', change_type: 'R', additions: 0, deletions: 0 },
      ] }],
    removed_shas: [retired],
  } })
  indexed = [root, release]
  delete env.KB_PROJECT
  delete env.KB_REPOSITORY
  expect(await invoke(['--ref', 'release'], checkout, {
    interactive: true,
    prompts: { text: async message => message.startsWith('Project ') ? 'product' : 'docs' },
  })).toMatchObject({ status: 0, error: '' })
  expect(posts[1].body).toMatchObject({ commit_sha: release, commits: [], removed_shas: [] })
})

it('uploads referenced assets from the target commit and binds every path on repeat sync', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1sAAAAASUVORK5CYII=', 'base64')
  const diagram = Buffer.from('@startuml\nAlice -> Bob\n@enduml\n')
  await mkdir(join(checkout, 'docs'))
  await mkdir(join(checkout, 'media'))
  await writeFile(join(checkout, 'docs', 'guide.md'), [
    '![Pixel](../media/pixel.png)', '![Copy][duplicate]', '![Pixel again](../media/./pixel.png)',
    '[Diagram][source]', '[Root diagram](.././2026:flow.puml/.)',
    '[duplicate]: ../media/copy.png', '[source]: ../media/Схема%20%231.PuML?download#example', '',
    '`![Inline example](../media/inline.png)`', '```md', '![Fenced example](../media/fenced.png)', '```', '',
    '![External](https://elsewhere/media/external.png)', '![Absolute](/media/absolute.png)',
    '![Scheme-relative](//media/absolute.png)', '![Anchor](#media/absolute.png)',
    '![Escapes the repository](../../media/traversal.png)',
    '![Encoded absolute](%2Fmedia/absolute.png)', '![Encoded traversal](%2E%2E/%2E%2E/media/traversal.png)',
    '[Raster hyperlink](../media/hyperlink.png)', '![Only in the working tree](../media/uncommitted.png)',
    '[unused]: ../media/unused.png', '',
  ].join('\n\n'))
  for (const name of ['pixel', 'copy', 'inline', 'fenced', 'external', 'absolute', 'traversal', 'hyperlink', 'unused']) {
    await writeFile(join(checkout, 'media', name + '.png'), png)
  }
  await writeFile(join(checkout, 'media', 'Схема #1.PuML'), diagram)
  await writeFile(join(checkout, '2026:flow.puml'), diagram)
  const sha = commit('Add Document Assets')
  await writeFile(join(checkout, 'media', 'pixel.png'), 'dirty working tree')
  await writeFile(join(checkout, 'media', 'uncommitted.png'), png)

  const pngHash = createHash('sha256').update(png).digest('hex')
  const diagramHash = createHash('sha256').update(diagram).digest('hex')
  const assets = [
    { path: 'media/pixel.png', sha256: pngHash }, { path: 'media/copy.png', sha256: pngHash },
    { path: 'media/Схема #1.PuML', sha256: diagramHash }, { path: '2026:flow.puml', sha256: diagramHash },
  ]
  const first = await invoke()
  expect(first).toMatchObject({ status: 0, error: '' })
  expect(first.output).toContain('Uploading Document Asset')
  expect(first.output).toContain('Document Assets: 2 uploaded, 2 skipped')
  expect(uploads).toEqual([
    { url: destination + '/assets/' + pngHash, headerPath: 'media/pixel.png', queryPath: null,
      contentType: 'application/octet-stream', body: png },
    { url: destination + '/assets/' + diagramHash, headerPath: undefined, queryPath: 'media/Схема #1.PuML',
      contentType: 'application/octet-stream', body: diagram },
  ])
  expect(calls.map(call => call.split(' ')[0])).toEqual(['GET', 'PUT', 'PUT', 'POST'])
  expect(posts[0].body).toMatchObject({ commit_sha: sha, assets })

  calls = []
  storedAssets = [pngHash, diagramHash]
  indexed = [sha]
  const repeat = await invoke()
  expect(repeat).toMatchObject({ status: 0, error: '' })
  expect(repeat.output).toContain('Document Assets: 0 uploaded, 4 skipped')
  expect(calls.map(call => call.split(' ')[0])).toEqual(['GET', 'POST'])
  expect(posts[1].body).toMatchObject({ commit_sha: sha, assets, commits: [] })
})

it.each([
  { status: 422, type: 'secret in content', detail: 'Secret detected (bearer-token)', code: 'secret_detected', rule: 'bearer-token', pathChecked: true,
    reason: /Secret detected \(bearer-token\)/ },
  { status: 422, type: 'invalid format', detail: 'Discard untrusted diagnostic ' + token, code: 'invalid_asset_format', pathChecked: true,
    reason: /content does not match its declared format/ },
  { status: 422, type: 'invalid format in the nested form', detail: 'Discard untrusted diagnostic ' + token, code: 'invalid_asset_format',
    nested: true, pathChecked: true, reason: /content does not match its declared format/ },
  { status: 422, type: 'secret in path', detail: 'Secret detected: ' + token, code: 'secret_detected', rule: token, pathChecked: false,
    reason: /Secret detected/ },
  { status: 413, type: 'size limit', detail: 'Document Asset exceeds 16 MiB', pathChecked: true, reason: /size limit/ },
  { status: 413, type: 'size limit before path check', detail: 'Server rejected upload: ' + token, pathChecked: false,
    reason: /size limit/ },
])('stops before push-sync on a rejected Asset upload (HTTP $status, $type)', async ({ reason, ...rejection }) => {
  const bodySecret = 'sensitive-private-asset-content'
  const name = rejection.pathChecked ? 'flow.puml' : 'private-asset-name.puml'
  const path = 'docs/' + name
  await mkdir(join(checkout, 'docs'))
  await writeFile(join(checkout, 'docs', 'guide.md'), '[PlantUML source](' + name + ')\n')
  await writeFile(join(checkout, path), '@startuml\nAuthorization: Bearer ' + bodySecret + '\n@enduml\n')
  commit('Add diagram')
  assetError = rejection

  const result = await invoke()
  expect(result).toMatchObject({ status: 1, error: expect.stringMatching(reason) })
  expect(result.error).toContain('HTTP ' + rejection.status)
  expect(result.error).not.toContain(bodySecret)
  expect(result.error).not.toContain(token)
  expect(result.output).not.toContain(path)
  if (rejection.pathChecked) expect(result.error).toContain(path)
  else expect(result.error).not.toContain(path)
  expect(calls.map(call => call.split(' ')[0])).toEqual(['GET', 'PUT'])
})

it('reads merge stats against the first parent and uses isolated attributes on Git 2.40', async () => {
  await writeFile(join(checkout, 'AGENTS.md'), 'root\n')
  const root = commit('Root')
  git('checkout', '-qb', 'topic')
  await writeFile(join(checkout, 'topic.txt'), 'from the topic\n')
  const topic = commit('Topic')
  git('checkout', '-q', 'main')
  await writeFile(join(checkout, 'main.txt'), 'from main\n')
  const firstParent = commit('Main side')
  git('merge', '-q', '--no-ff', 'topic', '-m', 'Merge topic')
  const sha = git('rev-parse', 'HEAD')
  await writeFile(join(checkout, '.gitattributes'), 'topic.txt -diff\n')
  await writeFile(join(checkout, '.git', 'info', 'attributes'), 'topic.txt -diff\n')
  indexed = [root, topic, firstParent]

  const bin = join(home, 'bin')
  const log = join(home, 'git.log')
  await mkdir(bin)
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  await writeFile(join(bin, 'git'), `#!/bin/sh
printf '%s\n' "$*" >> "$KB_TEST_GIT_LOG"
case "$1" in
  --version) printf 'git version 2.40.0\n'; exit 0 ;;
  fetch|pull) exit 99 ;;
esac
exec "$KB_TEST_GIT_REAL" "$@"
`, { mode: 0o700 })
  env = { ...env, PATH: bin + delimiter + env.PATH, KB_TEST_GIT_LOG: log, KB_TEST_GIT_REAL: realGit }

  expect(await invoke()).toMatchObject({ status: 0, error: '' })
  expect(posts[0].body).toMatchObject({ commit_sha: sha, commits: [{ sha, parents: [firstParent, topic],
    stats: { files: 1, additions: 1, deletions: 0 }, files: [
      { path: 'topic.txt', change_type: 'A', additions: 1, deletions: 0 },
    ] }], removed_shas: [] })
  const commands = (await readFile(log, 'utf8')).trim().split('\n')
  expect(commands).toContain('--version')
  expect(commands.some(command => command.startsWith('-c core.attributesfile=' + devNull + ' diff-tree '))).toBe(true)
  expect(commands.some(command => /(?:^|\s)(?:fetch|pull)(?:\s|$)/.test(command))).toBe(false)
  expect(commands.some(command => command.startsWith('--attr-source='))).toBe(false)
})

it('rejects a shallow checkout before posting', async () => {
  await writeFile(join(checkout, 'AGENTS.md'), 'root\n')
  commit('Root')
  await writeFile(join(checkout, 'AGENTS.md'), 'new\n')
  commit('New')
  const shallow = join(home, 'shallow')
  git('clone', '-q', '--depth=1', pathToFileURL(checkout).href, shallow)
  expect(await invoke([], shallow)).toMatchObject({ status: 1, output: '', error: expect.stringMatching(/shallow.*complete history/) })
  expect(calls).toEqual(['GET ' + destination + '/sync-state'])
})

it.each([
  [401, 'unauthorized', /authentication failed.*HTTP 401/],
  [403, 'forbidden', /write or admin.*HTTP 403/],
  [409, 'Repository uses pull sync', /pull sync.*HTTP 409/],
  [409, 'Repository changed during sync', /state changed.*HTTP 409.*Retry/],
  [422, 'unrecognized body', /rejected the sync snapshot.*HTTP 422/],
  [428, 'missing If-Match', /ETag is required.*HTTP 428.*Retry/],
])('reports HTTP %i with a safe diagnostic for %s', async (status, detail, expected) => {
  await writeFile(join(checkout, 'AGENTS.md'), 'root\n')
  commit('Root')
  const secretInServerDetail = 'sensitive-server-string'
  requestError = { status, detail: detail + ': ' + token + ' ' + secretInServerDetail }
  const result = await invoke()
  expect(result).toMatchObject({ status: 1, output: '', error: expect.stringMatching(expected) })
  expect(result.error).not.toContain(token)
  expect(result.error).not.toContain(secretInServerDetail)
})

it('prints only verified context from a structured push secret rejection in both body forms', async () => {
  const path = 'docs/guide.md'
  await mkdir(join(checkout, 'docs'))
  await writeFile(join(checkout, path), '# guide')
  const sha = commit('Root')
  const fingerprint = createHash('sha256').update(path).digest('hex')
  for (const [context, expected] of [
    [{ path }, `"${path}"`],
    [{ commit_sha: sha }, 'Commit ' + sha],
    [{ path_sha256: fingerprint }, 'SHA-256 ' + fingerprint],
    [{ path: token, commit_sha: 'not-a-commit', path_sha256: 'a'.repeat(64) }, 'sync snapshot'],
  ] as const) {
    for (const body of [
      { detail: { code: 'secret_detected', rule: 'github-token', message: token, ...context } },
      { code: 'secret_detected', rule: 'github-token', detail: token, ...context },
    ]) {
      requestError = { status: 422, body }
      const result = await invoke()
      expect(result).toMatchObject({ status: 1, output: '' })
      expect(result.error).toContain('Secret detected (github-token)')
      expect(result.error).toContain(expected)
      expect(result.error).not.toContain(token)
      expect(result.error).toContain('HTTP 422')
    }
  }
})

it('reports a committed snapshot with failed indexing and suppresses raw provider details', async () => {
  await writeFile(join(checkout, 'AGENTS.md'), 'root\n')
  const sha = commit('Root')
  const secretInWarning = 'private-provider-details'
  responseBody = { ...responseBody, indexing: 'failed', indexing_warning: 'Embeddings unavailable ' + token + ' ' + secretInWarning }
  const result = await invoke(['--wait'])
  expect(result).toMatchObject({ status: 0, error: '' })
  expect(result.output).toContain(sha)
  expect(result.output).toMatch(/Indexing: failed\nIndexing warning:/)
  expect(result.output).not.toContain(token)
  expect(result.output).not.toContain(secretInWarning)
  const retry = 'Retry the push or run kb sync to index pending chunks.'
  for (const [code, reason] of [
    ['embedding_unavailable', 'Local embedding service request failed'],
    ['embedding_dimension_mismatch', 'Embedding service returned a vector incompatible with the Contour dimension'],
    ['embedding_zero_vector', 'Embedding service returned a zero vector'],
  ] as const) {
    responseBody.indexing_warning = token
    responseBody.indexing_warning_code = code
    expect((await invoke(['--wait'])).output).toContain(`Indexing warning: Search indexing failed: ${reason}. ${retry}`)
  }
  const generic = 'Indexing warning: The Contour reported an indexing problem. Check the server logs.'
  for (const code of [undefined, 'brand_new_code']) {
    responseBody.indexing_warning = 'Search indexing failed: Local embedding service request failed. ' + retry + ' ' + token
    if (code) responseBody.indexing_warning_code = code
    else delete responseBody.indexing_warning_code
    const unknown = await invoke(['--wait'])
    expect(unknown.output).toContain(generic)
    expect(unknown.output).not.toContain('Local embedding service')
    expect(unknown.output).not.toContain(token)
  }

  responseBody.indexing_warning = token
  responseBody.indexing_warning_code = 'indexing_timeout'
  const timedOut = await invoke(['--wait'])
  expect(timedOut).toMatchObject({ status: 0, error: '' })
  expect(timedOut.output).toContain('Search indexing is still in progress. Retry kb-cli sync --wait to check pending chunks.')
  expect(timedOut.output).not.toContain(token)
})
