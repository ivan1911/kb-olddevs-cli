import * as clack from '@clack/prompts'

export interface Prompts {
  text(message: string, fallback?: string): Promise<string>
  password(message: string): Promise<string>
  confirm(message: string): Promise<boolean>
}

function answer<T>(result: T | symbol): T {
  if (typeof result === 'symbol') throw new Error('Cancelled.')
  return result
}

export const prompts: Prompts = {
  async text(message, fallback) {
    return answer(await clack.text({ message, defaultValue: fallback, placeholder: fallback }))
  },
  async password(message) {
    return answer(await clack.password({ message }))
  },
  async confirm(message) {
    return answer(await clack.confirm({ message }))
  },
}
