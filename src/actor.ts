import { requestJson } from './api.js'
import type { ActorIdentity } from './api-schema.gen.js'
import type { Profile } from './config.js'

export type Actor = Pick<ActorIdentity, 'id' | 'actor_name' | 'actor_type' | 'scope'>

export async function getActor(profile: Profile): Promise<Actor> {
  const actor = await requestJson(profile, '/actor/me') as Partial<Actor> | null
  if (!actor || ![actor.id, actor.actor_name, actor.actor_type, actor.scope].every(value => typeof value === 'string' && value.length)) {
    throw new Error('Invalid response from GET /actor/me.')
  }
  const { id, actor_name, actor_type, scope } = actor as Actor
  return { id, actor_name, actor_type, scope }
}
