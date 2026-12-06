import type { Profile } from './config.js'

export async function request({ apiUrl, token }: Profile, path: string, options: RequestInit = {}): Promise<Response> {
  try {
    const headers = new Headers(options.headers)
    headers.set('Authorization', 'Bearer ' + token)
    return await fetch(apiUrl + path, { signal: AbortSignal.timeout(15_000), ...options, headers, redirect: 'error' })
  } catch {
    throw new Error('Cannot reach the Contour API. Check the API URL and network connection.')
  }
}

export async function readJson(response: Response, operation: string): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    throw new Error('Invalid response from ' + operation + '.')
  }
}

export async function requestJson(profile: Profile, path: string, body?: object): Promise<unknown> {
  const method = body ? 'POST' : 'GET'
  const response = await request(profile, path, {
    method,
    headers: body && { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  })
  if (!response.ok) throw new Error(method + ' ' + path + ' failed (HTTP ' + response.status + ').')
  return readJson(response, method + ' ' + path)
}
