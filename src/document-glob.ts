// Match the server's glob.translate(..., recursive=True, include_hidden=True)
// grammar over Git paths, where '/' is the only separator.
const star = Symbol('star')
type Matcher = (value: string) => boolean
type Token = Matcher | typeof star

function matchTokens(tokens: Token[], values: string[]) {
  let tokenIndex = 0
  let valueIndex = 0
  let lastStar = -1
  let starEnd = 0
  while (valueIndex < values.length) {
    const token = tokens[tokenIndex]
    if (token === star) {
      lastStar = tokenIndex++
      starEnd = valueIndex
    } else if (token?.(values[valueIndex])) {
      tokenIndex++
      valueIndex++
    } else if (lastStar >= 0) {
      tokenIndex = lastStar + 1
      valueIndex = ++starEnd
    } else {
      return false
    }
  }
  while (tokens[tokenIndex] === star) tokenIndex++
  return tokenIndex === tokens.length
}

const any: Matcher = () => true

function characterClass(characters: string[]): Matcher {
  const chunks: string[][] = []
  let start = 0
  let dash = characters.indexOf('-', characters[0] === '!' ? 2 : 1)
  while (dash !== -1 && dash < characters.length - 1) {
    chunks.push(characters.slice(start, dash))
    start = dash + 1
    dash = characters.indexOf('-', dash + 3)
  }
  chunks.push(characters.slice(start))

  // A backwards range contributes no characters. Join its remaining literals.
  for (let index = chunks.length - 1; index > 0; index--) {
    const before = chunks[index - 1]
    const after = chunks[index]
    if (before.at(-1)!.codePointAt(0)! > after[0].codePointAt(0)!) {
      before.splice(-1, 1, ...after.slice(1))
      chunks.splice(index, 1)
    }
  }
  const negated = chunks[0][0] === '!'
  if (negated) chunks[0].shift()
  if (chunks.length === 1 && chunks[0].length === 0) return () => negated
  const body = chunks.map(chunk => chunk.map(char => '\\u{' + char.codePointAt(0)!.toString(16) + '}').join('')).join('-')
  const regex = new RegExp('[' + (negated ? '^' : '') + body + ']', 'u')
  return value => regex.test(value)
}

function segmentMatcher(segment: string): Matcher {
  const characters = [...segment]
  const tokens: Token[] = []
  for (let index = 0; index < characters.length; index++) {
    const character = characters[index]
    if (character === '*') {
      if (tokens.at(-1) !== star) tokens.push(star)
    } else if (character === '?') {
      tokens.push(any)
    } else if (character === '[') {
      const negated = characters[index + 1] === '!'
      const start = index + (negated ? 2 : 1)
      const close = characters.indexOf(']', start + (characters[start] === ']' ? 1 : 0))
      if (close === -1) {
        tokens.push(value => value === '[')
      } else {
        tokens.push(characterClass(characters.slice(index + 1, close)))
        index = close
      }
    } else {
      tokens.push(value => value === character)
    }
  }
  return value => matchTokens(tokens, [...value])
}

export function documentGlob(pattern: string): Matcher {
  const segments = pattern.split('/')
  const tokens: Token[] = []
  for (const [index, segment] of segments.entries()) {
    if (segment !== '**') {
      tokens.push(segmentMatcher(segment))
    } else if (index === segments.length - 1) {
      // A terminal globstar after a slash still needs a nonempty path suffix.
      tokens.push(any, star)
    } else if (segments[index + 1] !== '**') {
      tokens.push(star)
    }
  }
  return path => matchTokens(tokens, path.split('/'))
}
