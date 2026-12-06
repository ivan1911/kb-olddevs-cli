import { parse } from 'yaml'
import { documentGlob } from './document-glob.js'
import { type GitTree, utf8 } from './git.js'

const defaultIncludes = ['AGENTS.md', 'CLAUDE.md', 'CONTEXT.md', 'GLOSSARY.md', 'ARCHITECTURE.md', 'docs/**/*.md']
const invalidManifest = 'Invalid .kb.yaml in the target Git commit. Expected include and ignore_paths lists of repository-relative globs.'

function globList(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(pattern => typeof pattern === 'string' && pattern.trim() &&
    !pattern.includes('\0') && pattern.split('/').every(part => !['', '.', '..'].includes(part)))) {
    throw new Error(invalidManifest)
  }
  return value
}

function matches(patterns: string[]) {
  const compiled = patterns.map(documentGlob)
  return (path: string) => compiled.some(matchesPath => matchesPath(path))
}

function selection(manifest: string | null) {
  try {
    const parsed: unknown = manifest === null ? null : parse(manifest, { version: '1.1', merge: false, logLevel: 'error' })
    if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) throw new Error(invalidManifest)
    const fields = (parsed ?? {}) as { include?: unknown, ignore_paths?: unknown }
    return {
      included: matches(Object.hasOwn(fields, 'include') ? globList(fields.include) : defaultIncludes),
      ignored: matches(Object.hasOwn(fields, 'ignore_paths') ? globList(fields.ignore_paths) : []),
    }
  } catch {
    throw new Error(invalidManifest)
  }
}

function text(data: Buffer, error: string) {
  try {
    const content = utf8.decode(data)
    if (content.includes('\0')) throw new Error(error)
    return content
  } catch {
    throw new Error(error)
  }
}

export async function readDocuments(tree: GitTree) {
  const manifest = tree.regularFiles.get('.kb.yaml')
  if (tree.hasManifest && !manifest) throw new Error('Invalid .kb.yaml in the target Git commit. Expected a regular Git blob.')
  const manifest_yaml = manifest ? text(await tree.readBlob(manifest), invalidManifest) : null
  const { included, ignored } = selection(manifest_yaml)
  const documents = []
  for (const [path, objectId] of tree.regularFiles) {
    if (path.endsWith('.md') && included(path) && !ignored(path)) {
      const content = text(await tree.readBlob(objectId), 'A selected Document is not UTF-8 text (Git blob ' + objectId + ').')
      documents.push({ path, content })
    }
  }
  return { manifest_yaml, documents }
}
