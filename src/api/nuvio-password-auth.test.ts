import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  NuvioUnreachableError,
  signInWithPassword,
  signUpWithPassword,
} from './nuvio-password-auth.ts'

const credentials = {
  email: 'n@example.com',
  password: 'hunter2-secret',
  baseUrl: 'https://nuvio.example/',
  publishableKey: 'anon-key',
}

function fakeFetch(answer: () => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetchFn = async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return answer()
  }
  return { calls, fetchFn }
}

async function errorOf(attempt: Promise<unknown>): Promise<Error & { status?: number }> {
  const err = await attempt.then(
    () => assert.fail('expected a rejection'),
    (e: Error & { status?: number }) => e
  )
  assert.ok(!String(err.stack).includes(credentials.password))
  return err
}

test('a sign-in posts the credentials to Nuvio and maps the session', async () => {
  const { calls, fetchFn } = fakeFetch(() =>
    Response.json({
      access_token: 'a',
      refresh_token: 'r',
      expires_at: 1_900_000_000,
      expires_in: 60,
    })
  )
  assert.deepEqual(await signInWithPassword(fetchFn, credentials), {
    accessToken: 'a',
    refreshToken: 'r',
    expiresAt: 1_900_000_000_000,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://nuvio.example/auth/v1/token?grant_type=password')
  assert.equal(calls[0].init.method, 'POST')
  assert.deepEqual(calls[0].init.headers, {
    'Content-Type': 'application/json',
    apikey: 'anon-key',
  })
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    email: credentials.email,
    password: credentials.password,
  })
})

test('a session without expires_at falls back to expires_in', async () => {
  const { fetchFn } = fakeFetch(() =>
    Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 60 })
  )
  const before = Date.now()
  const { expiresAt } = await signInWithPassword(fetchFn, credentials)
  assert.ok(expiresAt >= before + 60_000 && expiresAt <= Date.now() + 60_000)
})

test('a wrong password reads as 401, other refusals as the service being unreachable', async () => {
  const cases: Array<[number, unknown, number, string]> = [
    [400, { error_code: 'invalid_credentials' }, 401, 'Invalid email or password'],
    [400, { error: 'invalid_grant' }, 401, 'Invalid email or password'],
    [401, {}, 401, 'Invalid email or password'],
    [403, {}, 401, 'Invalid email or password'],
    [400, { error_code: 'validation_failed' }, 502, 'Nuvio service unreachable'],
    [500, {}, 502, 'Nuvio service unreachable'],
    [200, {}, 502, 'Nuvio service unreachable'],
  ]
  for (const [status, body, expected, message] of cases) {
    const { calls, fetchFn } = fakeFetch(() => Response.json(body, { status }))
    const err = await errorOf(signInWithPassword(fetchFn, credentials))
    assert.deepEqual([err.status, err.message, calls.length], [expected, message, 1])
  }
})

test('a rate limit is reported once, with the wait when it is readable', async () => {
  for (const [retryAfter, wait] of [
    ['120', 'about 2 minutes'],
    ['7200', 'about 2 hours'],
    [null, 'a few minutes'],
  ] as const) {
    const { calls, fetchFn } = fakeFetch(
      () =>
        new Response('{}', {
          status: 429,
          headers: retryAfter ? { 'Retry-After': retryAfter } : {},
        })
    )
    const err = await errorOf(signInWithPassword(fetchFn, credentials))
    assert.equal(err.status, 429)
    assert.equal(
      err.message,
      `Nuvio is limiting sign-ins from this network. Try again in ${wait}, or use Sign in with QR code.`
    )
    assert.equal(calls.length, 1)
  }
})

test('only a request that got no answer counts as unreachable from the browser', async () => {
  const refused = await errorOf(
    signInWithPassword(async () => {
      throw new TypeError('Failed to fetch')
    }, credentials)
  )
  assert.ok(refused instanceof NuvioUnreachableError)

  const timedOut = await errorOf(
    signInWithPassword(async () => {
      throw new DOMException('timed out', 'TimeoutError')
    }, credentials)
  )
  assert.ok(!(timedOut instanceof NuvioUnreachableError))
  assert.equal(timedOut.status, 504)

  const { fetchFn } = fakeFetch(
    () => new Response(new ReadableStream({ start: (c) => c.error(new TypeError('network lost')) }))
  )
  const cutOff = await errorOf(signInWithPassword(fetchFn, credentials))
  assert.ok(!(cutOff instanceof NuvioUnreachableError))
  assert.equal(cutOff.status, 502)
})

test('public Nuvio is never retried through the server, even saved as a custom base', async () => {
  for (const baseUrl of ['https://api.nuvio.tv', 'https://API.nuvio.tv/']) {
    for (const [send, message] of [
      [signInWithPassword, "Couldn't reach Nuvio. Check your connection, or use Sign in with QR code."],
      [signUpWithPassword, "Couldn't reach Nuvio. Check your connection and try again."],
    ] as const) {
      let calls = 0
      const err = await errorOf(
        send(
          async () => {
            calls++
            throw new TypeError('Failed to fetch')
          },
          { ...credentials, baseUrl }
        )
      )
      assert.ok(!(err instanceof NuvioUnreachableError))
      assert.deepEqual([err.status, err.message, calls], [502, message, 1])
    }
  }
})

test('a base without a scheme never sends the password to this app', async () => {
  const { calls, fetchFn } = fakeFetch(() => Response.json({}))
  const err = await errorOf(
    signInWithPassword(fetchFn, { ...credentials, baseUrl: 'nuvio.example' })
  )
  assert.ok(err instanceof NuvioUnreachableError)
  assert.equal(calls.length, 0)
})

test('a signup maps the session, a pending confirmation and a refusal', async () => {
  const created = fakeFetch(() =>
    Response.json({ access_token: 'a', refresh_token: 'r', expires_at: 1_900_000_000 })
  )
  assert.equal((await signUpWithPassword(created.fetchFn, credentials))?.accessToken, 'a')
  assert.equal(created.calls[0].url, 'https://nuvio.example/auth/v1/signup')

  const pending = fakeFetch(() => Response.json({ id: 'user' }))
  assert.equal(await signUpWithPassword(pending.fetchFn, credentials), null)

  const taken = fakeFetch(() => Response.json({ msg: 'User already registered' }, { status: 422 }))
  const err = await errorOf(signUpWithPassword(taken.fetchFn, credentials))
  assert.deepEqual(
    [err.status, err.message],
    [400, 'Nuvio signup failed: 422 - User already registered']
  )
})
