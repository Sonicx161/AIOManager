import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

// Sign-in budget of Profile Quick-Add. Drives the real addNuvioProfiles,
// nuvioAuth/nuvioSignup and resilientFetch code with the stores stubbed through
// a module loader (the same pattern as accountSync-last-error.test.ts) and a
// synthetic fetch, so every count below is a request that would leave the browser.

const srcRoot = pathToFileURL(path.resolve('src') + path.sep).href
const STUBS: Record<string, string> = {
    'store/accountStore': `
    const ctl = () => globalThis.__quickAddCtl
    export const useAccountStore = {
      getState: () => ({
        accounts: ctl().accounts,
        addLocalAccount: async (name) => {
          if (ctl().failAccountFor === name) throw new Error('Account could not be saved')
          const id = 'acc-' + name
          ctl().accounts = [...ctl().accounts, { id, name, connections: [] }]
          return id
        },
        removeAccount: async (id) => { ctl().accounts = ctl().accounts.filter(a => a.id !== id) },
      }),
    }
    export const persistAccounts = () => {}
    export const getCachedAuthKey = async () => null
    export class StremioAuthKeyAlreadyAddedError extends Error {}
  `,
    'store/connectionStore': `
    const ctl = () => globalThis.__quickAddCtl
    export const useConnectionStore = {
      getState: () => ({
        addConnection: async (accountId, connection) => {
          ctl().offeredTokens.push(connection.credentials.accessToken)
          if (ctl().failConnectionFor === accountId) throw new Error('Connection could not be saved')
          ctl().accounts = ctl().accounts.map(a => a.id === accountId
            ? { ...a, connections: [{ ...connection, id: 'conn-' + accountId }] } : a)
        },
      }),
    }
  `,
    'store/syncStore': `
    export const useSyncStore = {
      getState: () => ({ serverUrl: '', auth: { id: 'user', password: 'pw', isAuthenticated: true } }),
      setState: () => {},
    }
    export const getSyncApiPath = () => 'https://aiom.example/api'
  `,
    'store/sync-store-helpers': `export const captureSyncOwnership = () => ({ assert: () => {} })`,
    'store/syncMutex': `export const acquireSyncMutex = async () => () => {}`,
    'store/authStore': `export const useAuthStore = { getState: () => ({ encryptionKey: 'key' }) }`,
    'api/stremio-client': `export const stremioClient = {}`,
    'lib/sync-auth': `export const getSyncPasswordHeader = async () => 'pw'`,
    'lib/session-sync-token': `export const getSessionGeneration = () => 1`,
    'lib/sync-trigger': `export const triggerSync = () => {}`,
    'lib/crypto': `export const encrypt = async (value) => value`,
    'lib/connection-identity': `export const resolvePrimaryStremio = () => undefined`,
    'lib/nuvio-data': `export const readNuvioProfiles = async () => [1, 2, 3, 4].map(i => ({ id: 'uuid-' + i, profile_index: i }))`,
}
const hooks =
    String.raw`
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const SRC = ${JSON.stringify(srcRoot)}
const STUBS = ` +
    JSON.stringify(STUBS) +
    String.raw`
export async function resolve(specifier, context, next) {
  let target = null
  if (specifier.startsWith('@/')) target = new URL(specifier.slice(2), SRC).href
  else if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) target = new URL(specifier, context.parentURL).href
  if (!target) return next(specifier, context)
  if (!/\.(ts|tsx|js|mjs|json)$/.test(target)) {
    for (const ext of ['.ts', '.tsx', '/index.ts']) {
      if (existsSync(fileURLToPath(target + ext))) { target = target + ext; break }
    }
  }
  const rel = target.startsWith(SRC) ? target.slice(SRC.length).replace(/\.(ts|tsx|js)$/, '') : null
  if (rel && STUBS[rel] !== undefined) return { url: 'data:text/javascript,' + encodeURIComponent(STUBS[rel]), shortCircuit: true }
  return next(target, context)
}
`
register('data:text/javascript,' + encodeURIComponent(hooks), import.meta.url)

interface TestAccount {
    id: string
    name: string
    connections: Array<{ id: string; platform: string; credentials: Record<string, string> }>
}
interface QuickAddCtl {
    accounts: TestAccount[]
    offeredTokens: string[]
    failAccountFor?: string
    failConnectionFor?: string
}

const LIMIT_MESSAGE = 'Nuvio is limiting sign-ins from this network. Try again in about 1 minute, or use Sign in with QR code.'
const EMAIL = 'n@example.com'
const checkedTokens = { accessToken: 'checked', refreshToken: 'checked-r', expiresAt: Date.now() + 3_600_000 }
const entry = (profileIndex: number) => ({ profileIndex, name: `P${profileIndex}` })

const SERVER_ROUTE = 'https://aiom.example/api/providers/nuvio/'
let signIns = 0
let requested: string[] = []
let ctl: QuickAddCtl

function reset(over: Partial<QuickAddCtl> = {}, limitFrom = Infinity) {
    signIns = 0
    requested = []
    ctl = {
        accounts: [{ id: 'source', name: 'Source', connections: [{ id: 'conn-source', platform: 'nuvio', credentials: { email: EMAIL, profileId: '1' } }] }],
        offeredTokens: [],
        ...over,
    }
    ;(globalThis as unknown as { __quickAddCtl: QuickAddCtl }).__quickAddCtl = ctl
    globalThis.fetch = async (input) => {
        const url = String(input)
        if (url.endsWith('/rpc/sync_pull_profiles')) return Response.json([])
        requested.push(url)
        signIns += 1
        if (signIns >= limitFrom) return Response.json({ code: 429 }, { status: 429, headers: { 'Retry-After': '60' } })
        return Response.json({ access_token: `fresh-${signIns}`, refresh_token: `fresh-${signIns}-r`, expires_in: 3600 })
    }
}

let addNuvioProfiles: typeof import('./profileQuickAdd.ts').addNuvioProfiles
let nuvioAuth: typeof import('../../api/hydra-providers.ts').nuvioAuth
let nuvioSignup: typeof import('../../api/hydra-providers.ts').nuvioSignup

test.before(async () => {
    reset()
    ;({ addNuvioProfiles } = await import('./profileQuickAdd.ts'))
    ;({ nuvioAuth, nuvioSignup } = await import('../../api/hydra-providers.ts'))
})

test('a rate-limited password sign-in or signup is sent once and never reaches the server route', async () => {
    for (const signIn of [nuvioAuth, nuvioSignup]) {
        reset({}, 1)
        await assert.rejects(signIn(EMAIL, 'pw'), { status: 429 })
        assert.equal(requested.length, 1)
        assert.ok(requested[0].startsWith('https://api.nuvio.tv/auth/v1/'))
    }
})

test('a backend the browser cannot reach falls back to one server request, even when that is rate limited', async () => {
    for (const [signIn, route] of [[nuvioAuth, 'auth'], [nuvioSignup, 'signup']] as const) {
        for (const status of [200, 429]) {
            reset()
            globalThis.fetch = async (input) => {
                requested.push(String(input))
                if (!String(input).startsWith(SERVER_ROUTE)) throw new TypeError('Failed to fetch')
                return Response.json(status === 200 ? { tokens: checkedTokens, profiles: [] } : { error: 'limited' }, { status })
            }
            const attempt = signIn(EMAIL, 'pw', undefined, 'http://nuvio.lan')
            if (status === 200) assert.deepEqual(await attempt, { tokens: checkedTokens, profiles: [] })
            else await assert.rejects(attempt, { status: 429, message: 'limited' })
            assert.equal(requested.length, 2)
            assert.equal(requested[1], SERVER_ROUTE + route)
        }
    }
})

test('a sign-in that timed out is not repeated through the server', async () => {
    reset()
    globalThis.fetch = async (input) => {
        requested.push(String(input))
        throw new DOMException('timed out', 'TimeoutError')
    }
    await assert.rejects(nuvioAuth(EMAIL, 'pw'), { status: 504 })
    assert.equal(requested.length, 1)
})

test('a failed profile read still completes the sign-in with an empty list', async () => {
    reset()
    const signInFetch = globalThis.fetch
    globalThis.fetch = async (input, init) => String(input).includes('/rpc/') ? Response.json({}, { status: 404 }) : signInFetch(input, init)
    const result = await nuvioAuth(EMAIL, 'pw')
    assert.equal(result.tokens.accessToken, 'fresh-1')
    assert.deepEqual(result.profiles, [])
})

test('the checked session goes to the first account and every later one signs in afresh', async () => {
    reset()
    const outcome = await addNuvioProfiles('source', EMAIL, 'pw', [entry(2), entry(3), entry(4)], { checkedTokens })
    assert.equal(outcome.succeeded, 3)
    assert.equal(signIns, 2)
    assert.deepEqual(ctl.offeredTokens, ['checked', 'fresh-1', 'fresh-2'])
})

test('a single-profile retry needs no sign-in beyond the check', async () => {
    reset()
    const outcome = await addNuvioProfiles('source', EMAIL, 'pw', [entry(2)], { checkedTokens })
    assert.equal(outcome.succeeded, 1)
    assert.equal(signIns, 0)
})

test('an already added profile or a failed account leaves the checked session for the next one', async () => {
    reset({ failAccountFor: 'P2' })
    const outcome = await addNuvioProfiles('source', EMAIL, 'pw', [entry(1), entry(2), entry(3)], { checkedTokens })
    assert.deepEqual(outcome.results.map(r => [r.ok, r.skipped]), [[false, true], [false, false], [true, false]])
    assert.equal(signIns, 0)
    assert.deepEqual(ctl.offeredTokens, ['checked'])
})

test('a session offered to a connection that failed is never offered to another account', async () => {
    reset({ failConnectionFor: 'acc-P2' })
    const outcome = await addNuvioProfiles('source', EMAIL, 'pw', [entry(2), entry(3)], { checkedTokens })
    assert.deepEqual(outcome.results.map(r => r.ok), [false, true])
    assert.deepEqual(ctl.offeredTokens, ['checked', 'fresh-1'])
})

test('a rate-limited sign-in fails the remaining profiles without signing in again', async () => {
    reset({}, 1)
    const outcome = await addNuvioProfiles('source', EMAIL, 'pw', [entry(2), entry(3), entry(4), entry(1)], { checkedTokens })
    assert.equal(signIns, 1)
    assert.equal(outcome.succeeded, 1)
    assert.equal(outcome.failed, 2)
    assert.deepEqual(outcome.results.map(r => r.error), [undefined, LIMIT_MESSAGE, LIMIT_MESSAGE, 'Already added'])
})
