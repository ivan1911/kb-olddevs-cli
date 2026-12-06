import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import type { GitTree } from './git.js'
import type { SnapshotAsset } from './sync-api.js'
import type { readDocuments } from './sync-documents.js'

type Documents = Awaited<ReturnType<typeof readDocuments>>['documents']
type Root = ReturnType<typeof fromMarkdown>
type MarkdownNode = Root | Root['children'][number]
const markdownOptions = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }
const imageExtensions = new Set(['.gif', '.jpg', '.jpeg', '.png', '.svg', '.webp'])
const unsafePath = /^\/|^[^/]*:|[\\\p{Cc}]/u

function* nodesOf(node: MarkdownNode): Generator<MarkdownNode> {
  yield node
  if ('children' in node) {
    for (const child of node.children) yield* nodesOf(child)
  }
}

function assetPath(document: string, url: string) {
  const [pathname] = url.split(/[?#]/, 1)
  let relative: string
  try {
    relative = decodeURIComponent(pathname)
  } catch {
    return
  }
  if (!relative || relative.length > 4096 || unsafePath.test(relative)) return

  const parts = document.split('/').slice(0, -1)
  for (const part of relative.split('/')) {
    if (part === '..') {
      if (!parts.length) return
      parts.pop()
    } else if (part && part !== '.') {
      parts.push(part)
    }
  }
  const path = parts.join('/')
  if (path.length <= 4096 && !unsafePath.test(path)) return path
}

function* referencedAssets(document: Documents[number]) {
  const tree = fromMarkdown(document.content, markdownOptions)
  const definitions = new Map<string, string>()
  for (const node of nodesOf(tree)) {
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url)
  }
  for (const node of nodesOf(tree)) {
    const image = node.type === 'image' || node.type === 'imageReference'
    if (!image && node.type !== 'link' && node.type !== 'linkReference') continue
    const url = 'url' in node ? node.url : definitions.get(node.identifier)
    const path = url && assetPath(document.path, url)
    if (!path) continue
    const extension = posix.extname(path).toLowerCase()
    if (extension === '.puml' || (image && imageExtensions.has(extension))) yield path
  }
}

export async function syncDocumentAssets(
  tree: GitTree,
  documents: Documents,
  existingHashes: string[],
  upload: (asset: SnapshotAsset, content: Buffer<ArrayBuffer>, checked: number, total: number) => Promise<void>,
) {
  const paths = new Map<string, string>()
  for (const document of documents) {
    for (const path of referencedAssets(document)) {
      const objectId = tree.regularFiles.get(path)
      if (objectId) paths.set(path, objectId)
    }
  }

  const known = new Set(existingHashes)
  const digests = new Map<string, string>()
  const assets: SnapshotAsset[] = []
  let uploaded = 0
  for (const [path, objectId] of paths) {
    let sha256 = digests.get(objectId)
    if (!sha256) {
      const content = await tree.readBlob(objectId)
      sha256 = createHash('sha256').update(content).digest('hex')
      digests.set(objectId, sha256)
      if (!known.has(sha256)) {
        await upload({ path, sha256 }, content, assets.length + 1, paths.size)
        known.add(sha256)
        uploaded++
      }
    }
    assets.push({ path, sha256 })
  }
  return { assets, uploaded, skipped: assets.length - uploaded }
}
