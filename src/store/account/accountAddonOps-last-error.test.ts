import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

// Behavioral regression tests for stale "Last error" after a confirmed push ---
// the accountAddonOps side of the recovery-clearing fix. These drive the real
// pushToConnections / backgroundSync code with the stores, the platform
// drivers and the server reconciler stubbed through a module loader (the same
// pattern as accountSync-last-error.test.ts): all outcomes are synthetic.
//
// Semantics under test:
// - a confirmed client-side Nuvio write, a confirmed server-reconciler write,
//   and a confirmed background Stremio write each retire the persisted
//   connection error AND the live connection-state entry;
// - a skipped (backoff) reconciler outcome never clears a recorded error.

const srcRoot = pathToFileURL(path.resolve('src') + path.sep).href
const STUBS: Record<string, string> = {
    'store/accountStore': `
    const ctl = () => globalThis.__syncCtl
    export const useAccountStore = {
      getState: () => ({ accounts: ctl().accounts }),
      setState: (partial) => {
        const cur = { accounts: ctl().accounts }
        const next = typeof partial === 'function' ? partial(cur) : partial
        if (next && next.accounts) ctl().accounts = next.accounts
        if (next) ctl().storeWrites.push(next)
      },
      subscribe: () => () => {},
    }
    export const getAccountById = (accounts, id) => accounts.find(a => a.id === id)
    export const persistAccounts = (accounts) => { ctl().persisted.push(structuredClone(accounts)) }
    export const acquireSyncMutex = async () => () => {}
    export const tryAcquireSyncMutex = async () => () => {}
    export const getEncryptionKey = () => ctl().encryptionKey
    export const getCachedAuthKey = async (sealed) => 'plain:' + sealed
    export const sanitizeAddonManifest = (manifest) => manifest
    export const isAuthError = (error) => {
      if (error?.isAuthError === true || error?.status === 401) return true
      const m = error instanceof Error ? error.message.toLowerCase() : ''
      return m.includes('invalid auth key') || m.includes('session does not exist') || m.includes('unauthorized')
    }
    export const isTransientSyncError = (error) => {
      const m = error instanceof Error ? error.message.toLowerCase() : ''
      return m.includes('proxy failed') || m.includes('network error') || m.includes('econnreset') || m.includes('etimedout')
    }
    export const refreshAuthKeyFromStoredPassword = async () => null
    export const applyAutopilotAddonFlags = async (accountId, addons) => ({ addons })
    export const needsDisabledAddonIdentityRepair = () => false
    export const invalidateAuthKeyCache = () => {}
    export const rememberAuthKey = async () => {}
    const primaryStremio = (account) => {
      const conns = account.connections || []
      return conns.find(c => c.id === account.primaryConnectionId && c.platform === 'stremio')
        || conns.find(c => c.platform === 'stremio') || null
    }
    export const getStremioConnection = (account) => {
      const conn = primaryStremio(account)
      if (conn) return conn
      if (!account.authKey || account.authKey.length <= 60) return null
      return { id: account.id + ':stremio', platform: 'stremio', connectionType: 'native', enabled: true, status: account.status, credentials: { authKey: account.authKey }, lastSync: 0, lastKnownAddonCount: 0, capabilities: ['addons'], consecutiveFailures: 0 }
    }
    export const getStremioAuthKey = (account) => {
      const conn = primaryStremio(account)
      if (conn) return conn.credentials?.authKey || ''
      if (account.authKey && account.authKey.length > 60) return account.authKey
      return ''
    }
    export const hasPlatformConnection = (account) => !!getStremioAuthKey(account) || !!(account.connections || []).some(c => c.enabled)
    export const setAccountLoading = () => {}
    export const clearAccountLoading = () => {}
    export const setAccountsLoading = () => {}
    export const clearAllAccountLoading = () => {}
  `,
    'store/authStore': `
    export const useAuthStore = { getState: () => ({ encryptionKey: globalThis.__syncCtl.encryptionKey }), subscribe: () => () => {} }
  `,
    'store/connectionStore': `
    export const useConnectionStore = {
      getState: () => ({ connectionStates: globalThis.__syncCtl.liveStates }),
      setState: (partial) => {
        const cur = { connectionStates: globalThis.__syncCtl.liveStates }
        const next = typeof partial === 'function' ? partial(cur) : partial
        if (next?.connectionStates) globalThis.__syncCtl.liveStates = next.connectionStates
      },
      subscribe: () => () => {},
    }
  `,
    'store/sync-store-helpers': `
    export const captureSyncOwnership = () => ({ assert: () => {}, current: () => true })
    export const syncRuntime = {}
    export class SyncOwnershipLostError extends Error {}
  `,
    'store/account/accountCanonical': `
    export const reconcileInboundCanonical = async () => false
    export const prepareAddonDiscovery = async () => true
  `,
    'store/account/addonActions': `
    export const reconcileServerAddonActions = async () => {}
    export const preSyncSweep = async ({ tryAcquire, sweep }) => {
      const release = tryAcquire ? await tryAcquire() : undefined
      if (!release) return null
      if (sweep) await sweep()
      return release
    }
    export const queueAddonActionDeletes = () => {}
    export const addonDeleteAcks = () => []
    export class InstallAbortedError extends Error {}
    export const makeInstallGuard = (options, ownership) => () => { ownership?.assert?.() }
    export const liftBlockedByInstance = () => false
    export const acquireInstallMutex = async () => () => {}
  `,
    'api/addons': `
    export const getAddons = async () => []
    export const fetchAddonManifest = async () => ({ manifest: { id: 'addon.one', name: 'Addon One', version: '1.2.3', resources: ['catalog'], types: ['movie'] } })
  `,
    'api/connection': `
    export const triggerReconciliation = (...a) => globalThis.__syncCtl.reconcile(...a)
    export const fetchConnectionToken = (...a) => globalThis.__syncCtl.fetchToken(...a)
    export const hashRejectedToken = async () => '0'.repeat(64)
    export const getConnectionStates = async () => ({})
    export const setConnectionProfile = async () => {}
  `,
    'api/stremio-client': `
    export const isRecoveredAddonCollection = () => false
  `,
    'lib/account-compat': `
    export const pushAddonsToStremioConnections = (...a) => globalThis.__syncCtl.pushStremio(...a)
    export const getStremioConnection = (account) => {
      const conns = account.connections || []
      return conns.find(c => c.id === account.primaryConnectionId && c.platform === 'stremio')
        || conns.find(c => c.platform === 'stremio') || null
    }
    export const getStremioAuthKey = (account) => {
      const conns = account.connections || []
      const conn = conns.find(c => c.id === account.primaryConnectionId && c.platform === 'stremio')
        || conns.find(c => c.platform === 'stremio')
      if (conn) return conn.credentials?.authKey || ''
      if (account.authKey && account.authKey.length > 60) return account.authKey
      return ''
    }
  `,
    'lib/connection-discovery': `
    export const absorbConnectionAddons = async (account) => ({ changed: false, addons: account.addons, failedReadConnIds: new Set(), failedReads: new Map(), reads: [], propagateDeletions: false, deletionConnIds: new Set() })
    export const invalidateConnectionCache = () => {}
  `,
    'lib/sync/syncManager': `
    export const syncManager = { isPendingRemoval: () => false, addPendingRemoval: () => {}, removePendingRemoval: () => {} }
  `,
    'lib/sync-trigger': `
    export const triggerSync = () => { globalThis.__syncCtl.triggerSyncCalls += 1 }
  `,
    'hooks/use-toast': `
    export const toast = (t) => { globalThis.__syncCtl.toasts.push(t) }
    export const useToast = () => ({ toast: (t) => globalThis.__syncCtl.toasts.push(t) })
  `,
    'lib/trace': `
    export const trace = () => {}
    export const briefAddons = () => ''
  `,
    'lib/manifest-cache': `
    export const getCachedManifest = () => null
    export const setCachedManifest = () => {}
    export const recordManifestFetchFailure = () => {}
    export const shouldSkipManifestFetch = () => false
    export const hydrateManifestCache = async () => {}
  `,
    'lib/manifest-placeholder': `
    export const isPlaceholderManifest = (m) => !m || !m.id || m.id === 'unknown' || !m.name || m.name === 'Unknown Addon'
    export const healPlaceholderAddons = async (addons) => ({ addons })
    export const rememberKnownManifests = () => {}
    export const restoreKnownManifests = (addons) => addons
    export const markManifestUnreachable = () => {}
    export const clearManifestUnreachable = () => {}
  `,
    'lib/autopilot/autopilotManager': `
    export const autopilotManager = { handleManualToggle: () => {} }
  `,
    'lib/drivers/factory': `
    export const nuvioDriverFor = (conn) => globalThis.__syncCtl.nuvioDrivers[conn.id]
      || { writeAddons: async () => { throw new Error('no driver stub for ' + conn.id) }, readPlugins: async () => [] }
  `,
    'lib/nuvio-token-cache': `
    export const setCachedNuvioToken = () => {}
    export const getCachedNuvioToken = () => null
  `,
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
  if (target) {
    if (!/\.(ts|tsx|js|mjs|json)$/.test(target)) {
      for (const ext of ['.ts', '.tsx', '/index.ts']) {
        if (existsSync(fileURLToPath(target + ext))) { target = target + ext; break }
      }
    }
    const rel = target.startsWith(SRC) ? target.slice(SRC.length).replace(/\.(ts|tsx|js)$/, '') : null
    if (rel && STUBS[rel] !== undefined) return { url: 'data:text/javascript,' + encodeURIComponent(STUBS[rel]), shortCircuit: true }
    return next(target, context)
  }
  if (STUBS[specifier] !== undefined) return { url: 'data:text/javascript,' + encodeURIComponent(STUBS[specifier]), shortCircuit: true }
  return next(specifier, context)
}
const TYPE_ONLY_FILES = new Set(['addon', 'account', 'cinemeta', 'provider', 'saved-addon'])
export async function load(url, context, next) {
  const result = await next(url, context)
  if (!url.startsWith(SRC) || !/\.tsx?$/.test(url) || result.source == null) return result
  let source = String(result.source)
  source = source.replace(/import\s+\{([^}]*)\}\s+from\s+'((?:@\/|\.\.\/|\.\/)types\/([^'/]+))'/g, (m, names, spec, file) => {
    return TYPE_ONLY_FILES.has(file.replace(/\.(ts|tsx)$/, '')) ? "import type {" + names + "} from '" + spec + "'" : m
  })
  source = source.replace(/import\.meta\.env/g, '({})')
  return { ...result, source }
}
`
register('data:text/javascript,' + encodeURIComponent(hooks), import.meta.url)

const T0 = Date.now() - 300_000
let seq = 0

interface TestManifest { id: string; name: string; version: string; resources: string[]; types: string[]; catalogs: unknown[] }
interface TestAddon { transportUrl: string; manifest: TestManifest; flags?: { enabled?: boolean }; metadata?: Record<string, unknown> }
interface TestConnection {
    id: string; platform: string; connectionType: string; enabled: boolean; status: string
    credentials: Record<string, string>; lastSync: number; lastKnownAddonCount: number
    capabilities: string[]; consecutiveFailures: number; lastError?: string; lastErrorAt?: number
}
interface TestAccount {
    id: string; name: string; authKey: string; addons: TestAddon[]; lastSync: Date
    status: string; lastError?: string; lastErrorAt?: number
    connections: TestConnection[]; primaryConnectionId: string
    deletedAddons: Record<string, number>; restoredAddons: Record<string, number>
}
interface LiveEntry {
    status: string; lastError: string | null; lastErrorAt: number | null
    lastSync: number; consecutiveFailures: number; skipCyclesRemaining: number
}
interface PushFailure { connectionId: string; error: unknown; isPrimary?: boolean }
interface ReconcileResult {
    synced: boolean
    changes: Array<{ type?: string; url?: string; platform: string; primary?: boolean }>
    connectionStates: Record<string, LiveEntry>
    connectionOutcomes: Record<string, { outcome: string; reason?: string; error?: string }>
}
interface NuvioDriverStub {
    writeAddons: (...args: unknown[]) => Promise<void>
    readPlugins: (...args: unknown[]) => Promise<unknown[]>
}
interface SyncCtl {
    accounts: TestAccount[]
    persisted: TestAccount[][]
    storeWrites: unknown[]
    toasts: unknown[]
    triggerSyncCalls: number
    encryptionKey: string
    liveStates: Record<string, Record<string, LiveEntry>>
    nuvioDrivers: Record<string, NuvioDriverStub>
    reconcileCalls: number
    fetchToken: (accountId: string, connectionId: string, platform: string) => Promise<{ accessToken: string; profileId: string; expiresAt: number }>
    pushStremio: (account: TestAccount, addons: TestAddon[], options?: unknown) => Promise<{ written: string[]; failed: PushFailure[] }>
    reconcile: (...args: unknown[]) => Promise<ReconcileResult>
}

function validManifest(id = 'addon.one'): TestManifest {
    return { id, name: 'Addon One', version: '1.2.3', resources: ['catalog'], types: ['movie'], catalogs: [] }
}
function makeAddon(): TestAddon {
    return { transportUrl: 'https://addon.example/manifest.json', manifest: validManifest(), flags: { enabled: true }, metadata: {} }
}
function makeConn(over: Partial<TestConnection> = {}): TestConnection {
    return Object.assign({
        id: 'conn-1', platform: 'nuvio', connectionType: 'native', enabled: true,
        status: 'error', credentials: { email: 'n@example.com', profileId: 'p1' },
        lastSync: T0, lastKnownAddonCount: 1, capabilities: ['addons'],
        consecutiveFailures: 3, lastError: 'Nuvio push failed (500)', lastErrorAt: T0,
    } satisfies TestConnection, over)
}
function makeAccount(conn: TestConnection, over: Partial<TestAccount> = {}): TestAccount {
    const n = ++seq
    return Object.assign({
        id: `acc-${n}`, name: 'Push Account', authKey: '', addons: [makeAddon()],
        lastSync: new Date(T0), status: 'active',
        connections: [conn], primaryConnectionId: conn.id,
        deletedAddons: {}, restoredAddons: {},
    } satisfies TestAccount, over)
}
function staleLive(lastError = 'Nuvio push failed (500)'): LiveEntry {
    return { status: 'error', lastError, lastErrorAt: T0, lastSync: T0, consecutiveFailures: 3, skipCyclesRemaining: 0 }
}
function resetCtl(accounts: TestAccount[], over: Partial<SyncCtl> = {}): SyncCtl {
    const value: SyncCtl = Object.assign({
        accounts: structuredClone(accounts),
        persisted: [] as TestAccount[][], storeWrites: [] as unknown[], toasts: [] as unknown[], triggerSyncCalls: 0,
        encryptionKey: 'test-key', liveStates: {} as Record<string, Record<string, LiveEntry>>, nuvioDrivers: {} as Record<string, NuvioDriverStub>, reconcileCalls: 0,
        fetchToken: async () => ({ accessToken: 'tok', profileId: 'p1', expiresAt: Date.now() + 3_600_000 }),
        pushStremio: async () => ({ written: [] as string[], failed: [] as PushFailure[] }),
        reconcile: async (): Promise<ReconcileResult> => ({ synced: true, changes: [], connectionStates: {}, connectionOutcomes: {} }),
    } satisfies SyncCtl, over)
    ;(globalThis as unknown as { __syncCtl: SyncCtl }).__syncCtl = value
    return value
}
const ctl = (): SyncCtl => (globalThis as unknown as { __syncCtl: SyncCtl }).__syncCtl
function accountOf(id: string): TestAccount {
    const found = ctl().accounts.find(a => a.id === id)
    assert.ok(found, `account ${id} exists`)
    return found
}
function connOf(account: TestAccount, connId: string): TestConnection {
    const found = account.connections.find(c => c.id === connId)
    assert.ok(found, `connection ${connId} exists`)
    return found
}
function findPersistedAccount(id: string): TestAccount | undefined {
    for (let i = ctl().persisted.length - 1; i >= 0; i--) {
        const found = ctl().persisted[i].find(a => a.id === id)
        if (found) return found
    }
    return undefined
}
function lastPersistedAccount(id: string): TestAccount {
    const found = findPersistedAccount(id)
    assert.ok(found, `no persisted snapshot for account ${id}`)
    return found
}
async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
    // Bounded by elapsed real time, not a counted number of scheduler turns:
    // turn counts are not deterministic across Node versions. The live patch
    // lands behind an awaited dynamic import after the persisted write.
    const deadline = Date.now() + timeoutMs
    for (;;) {
        if (predicate()) return true
        if (Date.now() >= deadline) return false
        await delay(1)
    }
}
function assertConnCleared(conn: TestConnection) {
    assert.equal(conn.status, 'active')
    assert.ok(!conn.lastError, `expected no lastError, got ${JSON.stringify(conn.lastError)}`)
    assert.ok(!conn.lastErrorAt, `expected no lastErrorAt, got ${JSON.stringify(conn.lastErrorAt)}`)
    assert.equal(conn.consecutiveFailures, 0)
    assert.ok(conn.lastSync > T0, `expected fresh lastSync, got ${conn.lastSync}`)
}
function assertLiveCleared(accountId: string, connId: string) {
    const live = ctl().liveStates[accountId]?.[connId]
    assert.ok(live, `expected a live connection-state entry for ${connId}`)
    assert.equal(live.status, 'active')
    assert.equal(live.lastError, null)
    assert.equal(live.lastErrorAt, null)
    assert.equal(live.consecutiveFailures, 0)
}

let pushToConnections: typeof import('./accountAddonOps.ts').pushToConnections
let toggleAddonEnabled: (accountId: string, url: string, enabled: boolean, silent?: boolean, targetIndex?: number, isAutopilot?: boolean) => Promise<void>

test.before(async () => {
    resetCtl([makeAccount(makeConn({ id: 'boot-nuvio' }))])
    const mod = await import('./accountAddonOps.ts')
    pushToConnections = mod.pushToConnections
    toggleAddonEnabled = mod.toggleAddonEnabled
})

test('confirmed client-side Nuvio write clears the persisted and live error', async () => {
    const conn = makeConn({ id: `nuvio-ok-${++seq}` })
    const account = makeAccount(conn)
    resetCtl([account], {
        liveStates: { [account.id]: { [conn.id]: staleLive() } },
        nuvioDrivers: { [conn.id]: { writeAddons: async () => {}, readPlugins: async () => [] } },
    })

    await pushToConnections(account.id)
    await waitFor(() => !connOf(accountOf(account.id), conn.id).lastError)

    assertConnCleared(connOf(accountOf(account.id), conn.id))
    assertConnCleared(connOf(lastPersistedAccount(account.id), conn.id))
    assertLiveCleared(account.id, conn.id)
})

test('a failed client-side Nuvio write falls back to the reconciler, whose confirmation clears the error', async () => {
    const conn = makeConn({ id: `nuvio-fallback-${++seq}` })
    const account = makeAccount(conn)
    resetCtl([account], {
        liveStates: { [account.id]: { [conn.id]: staleLive() } },
        nuvioDrivers: {
            [conn.id]: {
                writeAddons: async () => { throw new Error('Nuvio write failed (500)') },
                readPlugins: async () => [],
            },
        },
        reconcile: async () => {
            ctl().reconcileCalls += 1
            return {
                synced: true, changes: [],
                connectionStates: { [conn.id]: { status: 'active', lastError: null, lastErrorAt: null, lastSync: Date.now(), consecutiveFailures: 0, skipCyclesRemaining: 0 } },
                connectionOutcomes: { [conn.id]: { outcome: 'written' } },
            }
        },
    })

    await pushToConnections(account.id)

    assert.equal(ctl().reconcileCalls, 1)
    assertConnCleared(connOf(accountOf(account.id), conn.id))
    assertConnCleared(connOf(lastPersistedAccount(account.id), conn.id))
    assertLiveCleared(account.id, conn.id)
})

test('a confirmed server-reconciler Hydra write mirrors the clear into the persisted record', async () => {
    const conn = makeConn({
        id: `hydra-ok-${++seq}`, platform: 'hydra', connectionType: 'hydra-outbound', credentials: {},
        lastError: 'Hydra push failed (502)',
    })
    const account = makeAccount(conn)
    resetCtl([account], {
        liveStates: { [account.id]: { [conn.id]: staleLive('Hydra push failed (502)') } },
        reconcile: async () => {
            ctl().reconcileCalls += 1
            return {
                synced: true, changes: [],
                connectionStates: { [conn.id]: { status: 'active', lastError: null, lastErrorAt: null, lastSync: Date.now(), consecutiveFailures: 0, skipCyclesRemaining: 0 } },
                connectionOutcomes: { [conn.id]: { outcome: 'written' } },
            }
        },
    })

    await pushToConnections(account.id)

    assert.equal(ctl().reconcileCalls, 1)
    assertConnCleared(connOf(accountOf(account.id), conn.id))
    assertConnCleared(connOf(lastPersistedAccount(account.id), conn.id))
    assertLiveCleared(account.id, conn.id)
})

test('a backoff-skipped reconciler outcome never clears the recorded Hydra error', async () => {
    const conn = makeConn({
        id: `hydra-skip-${++seq}`, platform: 'hydra', connectionType: 'hydra-outbound', credentials: {},
        lastError: 'Hydra push failed (502)',
    })
    const account = makeAccount(conn)
    resetCtl([account], {
        liveStates: { [account.id]: { [conn.id]: staleLive('Hydra push failed (502)') } },
        reconcile: async () => ({
            synced: true, changes: [],
            // The server's real backoff shape: still errored with the failure
            // message, skipped only because the retry is deferred.
            connectionStates: { [conn.id]: { status: 'error', lastError: 'Hydra push failed (502)', lastErrorAt: T0, lastSync: T0, consecutiveFailures: 3, skipCyclesRemaining: 2 } },
            connectionOutcomes: { [conn.id]: { outcome: 'skipped', reason: 'backoff' } },
        }),
    })

    await pushToConnections(account.id)

    const stored = connOf(accountOf(account.id), conn.id)
    assert.equal(stored.status, 'error')
    assert.equal(stored.lastError, 'Hydra push failed (502)')
    const persisted = connOf(lastPersistedAccount(account.id), conn.id)
    assert.equal(persisted.status, 'error')
    assert.equal(persisted.lastError, 'Hydra push failed (502)')
    assert.equal(ctl().liveStates[account.id][conn.id].lastError, 'Hydra push failed (502)')
})

test('a skipped active/null reconciler response does not clear the existing live Hydra failure', async () => {
    const conn = makeConn({
        id: `hydra-skip-active-${++seq}`, platform: 'hydra', connectionType: 'hydra-outbound', credentials: {},
        lastError: 'Hydra push failed (502)',
    })
    const account = makeAccount(conn)
    resetCtl([account], {
        liveStates: { [account.id]: { [conn.id]: staleLive('Hydra push failed (502)') } },
        reconcile: async () => ({
            synced: true, changes: [],
            // A skipped pass may report a benign active/null state; that is
            // not a confirmed success and must not retire the live failure.
            connectionStates: { [conn.id]: { status: 'active', lastError: null, lastErrorAt: null, lastSync: T0, consecutiveFailures: 0, skipCyclesRemaining: 3 } },
            connectionOutcomes: { [conn.id]: { outcome: 'skipped', reason: 'backoff' } },
        }),
    })

    await pushToConnections(account.id)

    const stored = connOf(accountOf(account.id), conn.id)
    assert.equal(stored.status, 'error')
    assert.equal(stored.lastError, 'Hydra push failed (502)')
    // Nothing changed, so no persist may rewrite the record either; if a
    // snapshot was taken it must carry the same failure.
    const persistedAcc = findPersistedAccount(account.id)
    if (persistedAcc) {
        assert.equal(connOf(persistedAcc, conn.id).status, 'error')
        assert.equal(connOf(persistedAcc, conn.id).lastError, 'Hydra push failed (502)')
    }
    const live = ctl().liveStates[account.id][conn.id]
    assert.equal(live.status, 'error')
    assert.equal(live.lastError, 'Hydra push failed (502)')
})

test('a confirmed background Stremio write clears that login’s persisted and live error', async () => {
    const connId = `stremio-bg-${++seq}`
    const conn = makeConn({
        id: connId, platform: 'stremio', credentials: { authKey: 'sealed-stremio', email: 'a@example.com' },
        lastError: 'Stremio request blocked by WAF (403)',
    })
    const account = makeAccount(conn, { authKey: 'sealed-stremio', status: 'error', lastError: 'Stremio request blocked by WAF (403)', lastErrorAt: T0 })
    resetCtl([account], {
        liveStates: { [account.id]: { [connId]: staleLive('Stremio request blocked by WAF (403)') } },
        pushStremio: async () => ({ written: [connId], failed: [] }),
    })

    const url = account.addons[0].transportUrl
    await toggleAddonEnabled(account.id, url, false, false, undefined, true)
    // Persisted clears first; the live patch follows behind an awaited dynamic
    // import in backgroundSync, so wait for BOTH before asserting either.
    const settled = await waitFor(() =>
        !connOf(accountOf(account.id), connId).lastError
        && ctl().liveStates[account.id]?.[connId]?.status === 'active'
        && ctl().liveStates[account.id]?.[connId]?.lastError == null)
    assert.ok(settled, 'background sync never cleared the persisted and live Stremio error')

    assertConnCleared(connOf(accountOf(account.id), connId))
    assertConnCleared(connOf(lastPersistedAccount(account.id), connId))
    assertLiveCleared(account.id, connId)
})
