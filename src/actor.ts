import type { Profile } from './config.js'

export interface Actor {
  id: string
  actor_name: string
  actor_type: string
  scope: string
}

export async function getActor({ apiUrl, token }: Profile): Promise<Actor> {
  let response: Response
  try {
    response = await fetch(apiUrl + '/actor/me', {
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw new Error('Cannot reach the Contour API. Check the API URL and network connection.')
  }
  if (!response.ok) throw new Error('GET /actor/me failed (HTTP ' + response.status + ').')
  try {
    const { id, actor_name, actor_type, scope } = await response.json()
    if (![id, actor_name, actor_type, scope].every(value => typeof value === 'string' && value.length)) {
      throw new Error()
    }
    return { id, actor_name, actor_type, scope }
  } catch {
    throw new Error('Invalid response from GET /actor/me.')
  }
}
