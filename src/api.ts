import type { Profile } from './config.js'

export async function requestJson({ apiUrl, token }: Profile, path: string, body?: object): Promise<unknown> {
  const method = body ? 'POST' : 'GET'
  let response: Response
  try {
    response = await fetch(apiUrl + path, {
      method,
      headers: { Authorization: 'Bearer ' + token, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw new Error('Cannot reach the Contour API. Check the API URL and network connection.')
  }
  if (!response.ok) throw new Error(method + ' ' + path + ' failed (HTTP ' + response.status + ').')
  try {
    return await response.json()
  } catch {
    throw new Error('Invalid response from ' + method + ' ' + path + '.')
  }
}
