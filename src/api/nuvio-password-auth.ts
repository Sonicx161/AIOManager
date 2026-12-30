import { parseRetryAfterMs } from '../lib/nuvio-rate-limit.ts'

// Password sign-in and signup sent straight to Nuvio, so its per-address limit
// applies to the person signing in. Requests, tokens and error wording mirror
// server/providers/nuvio-driver.js and server/routes/nuvio-route-helpers.js.

const AUTH_TIMEOUT_MS = 30_000
const MAX_STATED_WAIT_SEC = 48 * 60 * 60
const UNREACHABLE_MESSAGE = 'Nuvio service unreachable'
const PUBLIC_NUVIO_HOST = 'api.nuvio.tv'
// GoTrue answers 400 (not 401) for a wrong password.
const AUTH_REJECTION_CODES = /^(invalid_credentials|invalid_grant)$/

export interface NuvioTokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
}

export interface NuvioPasswordCredentials {
  email: string
  password: string
  baseUrl: string
  publishableKey: string
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>

/** The browser got no answer from a self-hosted Nuvio (CORS, mixed content, DNS); the server route may still reach it. */
export class NuvioUnreachableError extends Error {}

function failure(message: string, status: number): Error {
  return Object.assign(new Error(message), { status })
}

function statedWait(retryAfter: string | null): string {
  const ms = parseRetryAfterMs(retryAfter)
  const seconds = ms === null ? 0 : Math.ceil(ms / 1000)
  if (seconds <= 0 || seconds > MAX_STATED_WAIT_SEC) return 'a few minutes'
  const minutes = Math.ceil(seconds / 60)
  if (minutes > 90) return `about ${Math.ceil(minutes / 60)} hours`
  return `about ${minutes} minute${minutes === 1 ? '' : 's'}`
}

async function postCredentials(
  fetchFn: FetchLike,
  path: string,
  credentials: NuvioPasswordCredentials,
  messages: { timeout: string; unreachable: string }
) {
  const { email, password, baseUrl, publishableKey } = credentials
  let url: URL | undefined
  let res: Response
  try {
    // new URL refuses a base without a scheme, which fetch would resolve against this app's own origin.
    url = new URL(`${baseUrl.replace(/\/+$/, '')}${path}`)
    res = await fetchFn(url.href, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: publishableKey },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    })
  } catch (err) {
    if (err instanceof TypeError) {
      // A 429 without CORS headers also reads as unreachable, so public Nuvio never goes through the shared server.
      if (url?.hostname === PUBLIC_NUVIO_HOST) throw failure(messages.unreachable, 502)
      throw new NuvioUnreachableError(UNREACHABLE_MESSAGE)
    }
    const name = (err as { name?: string } | null)?.name
    throw name === 'TimeoutError' || name === 'AbortError'
      ? failure(messages.timeout, 504)
      : failure(UNREACHABLE_MESSAGE, 502)
  }
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null
  return { res, data }
}

function tokensFrom(data: Record<string, unknown> | null): NuvioTokens | null {
  if (typeof data?.access_token !== 'string' || !data.access_token) return null
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token as string,
    expiresAt: data.expires_at
      ? Number(data.expires_at) * 1000
      : Date.now() + (Number(data.expires_in) || 3600) * 1000,
  }
}

export async function signInWithPassword(
  fetchFn: FetchLike,
  credentials: NuvioPasswordCredentials
): Promise<NuvioTokens> {
  const { res, data } = await postCredentials(
    fetchFn,
    '/auth/v1/token?grant_type=password',
    credentials,
    {
      timeout: 'Nuvio login timed out. Supabase may be cold-starting. Please try again in a few seconds.',
      unreachable: "Couldn't reach Nuvio. Check your connection, or use Sign in with QR code.",
    }
  )
  if (res.status === 429) {
    throw failure(
      `Nuvio is limiting sign-ins from this network. Try again in ${statedWait(res.headers.get('retry-after'))}, or use Sign in with QR code.`,
      429
    )
  }
  if (
    res.status === 401 ||
    res.status === 403 ||
    (res.status === 400 && AUTH_REJECTION_CODES.test(String(data?.error_code || data?.error || '')))
  ) {
    throw failure('Invalid email or password', 401)
  }
  const tokens = res.ok ? tokensFrom(data) : null
  if (!tokens) throw failure(UNREACHABLE_MESSAGE, 502)
  return tokens
}

/** Resolves to null when Nuvio created the account but wants the email confirmed first. */
export async function signUpWithPassword(
  fetchFn: FetchLike,
  credentials: NuvioPasswordCredentials
): Promise<NuvioTokens | null> {
  const { res, data } = await postCredentials(
    fetchFn,
    '/auth/v1/signup',
    credentials,
    {
      timeout: 'Nuvio signup timed out. Please try again.',
      unreachable: "Couldn't reach Nuvio. Check your connection and try again.",
    }
  )
  if (res.status === 429) throw failure('Too many attempts. Please wait a few minutes.', 429)
  if (res.status === 400 || res.status === 403 || res.status === 422) {
    const detail = data?.msg || data?.error_description || data?.message
    throw failure(`Nuvio signup failed: ${res.status}${detail ? ` - ${detail}` : ''}`, 400)
  }
  if (!res.ok || !data) throw failure(UNREACHABLE_MESSAGE, 502)
  return tokensFrom(data)
}
