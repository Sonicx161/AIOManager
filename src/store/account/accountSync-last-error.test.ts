import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

// Behavioral regression tests for stale "Last error" surviving a confirmed sync
// recovery. These drive the real syncAccount/syncAllAccounts code in
// accountSync.ts with the stores and network boundaries stubbed through a
// module loader (the same pattern as activity-dismissal.test.ts): every
// failure/success below is synthetic, no live data or network is touched.
//
// Expected semantics under test:
// - a confirmed live read (or confirmed write) retires the account-level and
//   per-connection error in the store, in the persisted account blob, and in
//   the live connection-state entry the UI prefers;
// - a failed, skipped, recovered (unverified) or never-attempted source never
//   clears a recorded error: a partial pass keeps the still-failing source's
//   error visible instead of declaring full recovery.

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
    'store/addonStore': `
    export const useAddonStore = { getState: () => ({ syncAccountState: async (...a) => { globalThis.__syncCtl.addonSync.push(a) } }), setState: () => {}, subscribe: () => () => {} }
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
  `,
    'store/uiStore': `
    export const useUIStore = { getState: () => ({ isPrivacyModeEnabled: false, privacyLevelNames: 0 }) }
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
  `,
    'api/addons': `
    export const getAddons = (...a) => globalThis.__syncCtl.getAddons(...a)
    export const fetchAddonManifest = async (...a) => ({ manifest: await globalThis.__syncCtl.fetchManifest(...a) })
  `,
    'api/stremio-client': `
    export const isRecoveredAddonCollection = () => globalThis.__syncCtl.recoveredRead === true
  `,
    'api/connection': `
    export const triggerReconciliation = (...a) => globalThis.__syncCtl.reconcile(...a)
    export const fetchConnectionToken = async () => { throw new Error('token fetch not stubbed') }
    export const hashRejectedToken = async () => '0'.repeat(64)
    export const getConnectionStates = async () => ({})
    export const setConnectionProfile = async () => {}
  `,
    'lib/account-compat': `
    export const pushAddonsToStremioConnections = (...a) => globalThis.__syncCtl.pushStremio(...a)
    export const getStremioConnection = (account) => (account.connections || []).find(c => c.platform === 'stremio') || null
    export const getStremioAuthKey = (account) => (account.connections || []).find(c => c.platform === 'stremio')?.credentials?.authKey || ''
  `,
    'lib/connection-discovery': `
    export const absorbConnectionAddons = (...a) => globalThis.__syncCtl.absorb(...a)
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
    export const getCachedManifest = (url) => globalThis.__syncCtl.cachedManifests?.get(url) ?? null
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

const WAF = 'Stremio request blocked by WAF (403)'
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
interface AbsorbResult {
    changed: boolean; addons: TestAddon[]
    failedReadConnIds: Set<string>; failedReads: Map<string, { message: string; isAuthError: boolean }>
    reads: Array<{ connectionId: string }>; propagateDeletions: boolean; deletionConnIds: Set<string>
}
interface ReconcileResult {
    synced: boolean
    changes: Array<{ type?: string; url?: string; platform: string; primary?: boolean }>
    connectionStates: Record<string, LiveEntry>
    connectionOutcomes: Record<string, { outcome: string; reason?: string; error?: string }>
}
interface SyncCtl {
    accounts: TestAccount[]
    persisted: TestAccount[][]
    storeWrites: unknown[]
    toasts: unknown[]
    triggerSyncCalls: number
    encryptionKey: string
    liveStates: Record<string, Record<string, LiveEntry>>
    addonSync: unknown[][]
    cachedManifests: Map<string, unknown>
    recoveredRead: boolean
    getAddons: (authKey: string, accountId: string, forceRefresh?: boolean) => Promise<TestAddon[]>
    fetchManifest: (url: string, accountId?: string) => Promise<TestManifest>
    pushStremio: (account: TestAccount, addons: TestAddon[], options?: unknown) => Promise<{ written: string[]; failed: PushFailure[] }>
    absorb: (account: TestAccount, accountId: string) => Promise<AbsorbResult>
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
        id: 'conn-1', platform: 'stremio', connectionType: 'native', enabled: true,
        status: 'error', credentials: { authKey: 'sealed-stremio', email: 'a@example.com' },
        lastSync: T0, lastKnownAddonCount: 1, capabilities: ['addons'],
        consecutiveFailures: 2, lastError: WAF, lastErrorAt: T0,
    } satisfies TestConnection, over)
}
function makeAccount(over: Partial<TestAccount> = {}): TestAccount {
    const n = ++seq
    const id = over.id ?? `acc-${n}`
    const connId = over.primaryConnectionId ?? `stremio-${n}`
    return Object.assign({
        id, name: 'Sync Account', authKey: 'sealed-stremio', addons: [makeAddon()],
        lastSync: new Date(T0), status: 'error', lastError: WAF, lastErrorAt: T0,
        connections: [makeConn({ id: connId })], primaryConnectionId: connId,
        deletedAddons: {}, restoredAddons: {},
    } satisfies TestAccount, over)
}
function staleLiveEntry(): LiveEntry {
    return { status: 'error', lastError: WAF, lastErrorAt: T0, lastSync: T0, consecutiveFailures: 2, skipCyclesRemaining: 1 }
}
function resetCtl(accounts: TestAccount[], over: Partial<SyncCtl> = {}): SyncCtl {
    const value: SyncCtl = Object.assign({
        accounts: structuredClone(accounts),
        persisted: [] as TestAccount[][], storeWrites: [] as unknown[], toasts: [] as unknown[], triggerSyncCalls: 0,
        encryptionKey: 'test-key', liveStates: {} as Record<string, Record<string, LiveEntry>>, addonSync: [] as unknown[][], cachedManifests: new Map<string, unknown>(),
        recoveredRead: false,
        getAddons: async () => accounts[0].addons.map(a => structuredClone(a)),
        fetchManifest: async () => validManifest(),
        pushStremio: async () => ({ written: accounts[0].connections.filter(c => c.platform === 'stremio').map(c => c.id), failed: [] as PushFailure[] }),
        absorb: async (account: TestAccount): Promise<AbsorbResult> => ({ changed: false, addons: account.addons, failedReadConnIds: new Set<string>(), failedReads: new Map<string, { message: string; isAuthError: boolean }>(), reads: [], propagateDeletions: false, deletionConnIds: new Set<string>() }),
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
function lastPersistedAccount(id: string): TestAccount {
    for (let i = ctl().persisted.length - 1; i >= 0; i--) {
        const found = ctl().persisted[i].find(a => a.id === id)
        if (found) return found
    }
    assert.fail(`no persisted snapshot for account ${id}`)
}
async function flush() {
    // Let fire-and-forget dynamic imports (the reconciler live merge) land.
    // Real elapsed time, not a counted number of scheduler turns: import
    // resolution timing varies by Node version.
    await delay(50)
}
async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
        if (predicate()) return true
        if (Date.now() >= deadline) return false
        await delay(1)
    }
}
function assertCleared(rec: { lastError?: string | null; lastErrorAt?: number | null }, label: string) {
    assert.ok(!rec.lastError, `${label}: expected no lastError, got ${JSON.stringify(rec.lastError)}`)
    assert.ok(!rec.lastErrorAt, `${label}: expected no lastErrorAt, got ${JSON.stringify(rec.lastErrorAt)}`)
}
function assertAccountCleared(account: TestAccount) {
    assert.equal(account.status, 'active')
    assertCleared(account, 'account')
}
function assertConnCleared(conn: TestConnection) {
    assert.equal(conn.status, 'active')
    assertCleared(conn, `connection ${conn.id}`)
    assert.equal(conn.consecutiveFailures, 0)
    assert.ok(conn.lastSync > T0, `connection ${conn.id}: expected fresh lastSync, got ${conn.lastSync}`)
}

let syncAccount: (id: string, force?: boolean, intent?: 'passive' | 'user') => Promise<void>
let syncAllAccounts: (silent?: boolean) => Promise<boolean>

test.before(async () => {
    resetCtl([makeAccount()])
    const mod = await import('./accountSync.ts')
    syncAccount = mod.syncAccount
    syncAllAccounts = mod.syncAllAccounts
})

test('Stremio WAF 403 failure, then a confirmed re-sync clears account, connection, persisted blob and live entry', async () => {
    const account = makeAccount()
    const connId = account.primaryConnectionId
    resetCtl([account], {
        liveStates: { [account.id]: { [connId]: staleLiveEntry() } },
        getAddons: async () => { throw Object.assign(new Error(WAF), { status: 403 }) },
    })

    // Synthetic WAF failure: the account records the error.
    await assert.rejects(() => syncAccount(account.id, true, 'user'), /403/)
    await flush()
    let acc = accountOf(account.id)
    assert.equal(acc.status, 'error')
    assert.equal(acc.lastError, WAF)
    assert.equal(lastPersistedAccount(account.id).lastError, WAF)
    assert.equal(ctl().liveStates[account.id][connId].lastError, WAF)

    // The WAF clears; the same addons now read and write back confirmed.
    ctl().getAddons = async () => [makeAddon()]
    await syncAccount(account.id, true, 'user')
    await flush()

    acc = accountOf(account.id)
    assertAccountCleared(acc)
    assertConnCleared(connOf(acc, connId))

    const persisted = lastPersistedAccount(account.id)
    assertAccountCleared(persisted)
    assertConnCleared(connOf(persisted, connId))
    // Reloading the persisted blob (as storage would) must not resurrect it.
    const reloaded = JSON.parse(JSON.stringify(persisted))
    assertCleared(reloaded, 'reloaded account')
    assertCleared(reloaded.connections[0], 'reloaded connection')

    const live = ctl().liveStates[account.id][connId]
    assert.equal(live.status, 'active')
    assert.equal(live.lastError, null)
    assert.equal(live.lastErrorAt, null)
    assert.equal(live.consecutiveFailures, 0)
})

test('a stale persisted account recovered by a passive confirmed read clears store and persisted blob', async () => {
    const account = makeAccount()
    const connId = account.primaryConnectionId
    resetCtl([account], { liveStates: { [account.id]: { [connId]: staleLiveEntry() } } })

    await syncAccount(account.id, false, 'passive')
    await flush()

    const acc = accountOf(account.id)
    assertAccountCleared(acc)
    assertConnCleared(connOf(acc, connId))
    const persisted = lastPersistedAccount(account.id)
    assertAccountCleared(persisted)
    assertConnCleared(connOf(persisted, connId))
    assert.equal(ctl().liveStates[account.id][connId].lastError, null)
})

test('syncAllAccounts sweep recovery clears the stale Stremio error', async () => {
    const account = makeAccount()
    const connId = account.primaryConnectionId
    resetCtl([account], { liveStates: { [account.id]: { [connId]: staleLiveEntry() } } })

    assert.equal(await syncAllAccounts(true), true)
    await flush()

    const acc = accountOf(account.id)
    assertAccountCleared(acc)
    assertConnCleared(connOf(acc, connId))
    assertConnCleared(connOf(lastPersistedAccount(account.id), connId))
    assert.equal(ctl().liveStates[account.id][connId].lastError, null)
})

test('partial mixed reads: Stremio confirms and clears, the failing Nuvio keeps its fresh error', async () => {
    const n = ++seq
    const stremioId = `stremio-${n}`
    const nuvioId = `nuvio-${n}`
    const account = makeAccount({
        connections: [
            makeConn({ id: stremioId }),
            makeConn({ id: nuvioId, platform: 'nuvio', credentials: { email: 'n@example.com', profileId: 'p1' }, lastError: 'Nuvio read failed (503)', lastErrorAt: T0 }),
        ],
        primaryConnectionId: stremioId,
    })
    resetCtl([account], {
        liveStates: {
            [account.id]: {
                [stremioId]: staleLiveEntry(),
                [nuvioId]: { ...staleLiveEntry(), lastError: 'Nuvio read failed (503)' },
            },
        },
        absorb: async () => ({
            changed: false, addons: account.addons,
            failedReadConnIds: new Set([nuvioId]),
            failedReads: new Map([[nuvioId, { message: 'Nuvio read failed (503)', isAuthError: false }]]),
            reads: [], propagateDeletions: false, deletionConnIds: new Set(),
        }),
    })

    await syncAccount(account.id, false, 'passive')
    await flush()

    const acc = accountOf(account.id)
    // Not every attempted source confirmed: the account keeps the failing
    // source's error rather than reporting a clean recovery.
    assert.equal(acc.status, 'active')
    assert.equal(acc.lastError, 'Nuvio read failed (503)')
    assertConnCleared(connOf(acc, stremioId))
    const nuvio = connOf(acc, nuvioId)
    assert.equal(nuvio.status, 'error')
    assert.equal(nuvio.lastError, 'Nuvio read failed (503)')
    assert.ok((nuvio.lastErrorAt ?? 0) >= T0)

    const persisted = lastPersistedAccount(account.id)
    assert.equal(persisted.lastError, 'Nuvio read failed (503)')
    assertConnCleared(connOf(persisted, stremioId))
    assert.equal(connOf(persisted, nuvioId).lastError, 'Nuvio read failed (503)')

    assert.equal(ctl().liveStates[account.id][stremioId].lastError, null)
    assert.equal(ctl().liveStates[account.id][nuvioId].lastError, 'Nuvio read failed (503)')
    assert.equal(ctl().liveStates[account.id][nuvioId].status, 'error')
})

test('a recovered (unverified) Stremio read never clears the recorded error', async () => {
    const account = makeAccount()
    const connId = account.primaryConnectionId
    resetCtl([account], {
        recoveredRead: true,
        liveStates: { [account.id]: { [connId]: staleLiveEntry() } },
    })

    await syncAccount(account.id, false, 'passive')
    await flush()

    const acc = accountOf(account.id)
    assert.equal(acc.lastError, WAF)
    const conn = connOf(acc, connId)
    assert.equal(conn.status, 'error')
    assert.equal(conn.lastError, WAF)
    assert.equal(conn.lastSync, T0)
    assert.equal(ctl().liveStates[account.id][connId].lastError, WAF)
})

test('a pass that attempts no source never clears the recorded error', async () => {
    const account = makeAccount({ authKey: '', connections: [], primaryConnectionId: undefined })
    resetCtl([account])

    await syncAccount(account.id, false, 'passive')
    await flush()

    const acc = accountOf(account.id)
    assert.equal(acc.lastError, WAF)
    assert.equal(lastPersistedAccount(account.id).lastError, WAF)
})

test('Nuvio confirmed by the server reconciler clears persisted and live error', async () => {
    const n = ++seq
    const stremioId = `stremio-${n}`
    const nuvioId = `nuvio-${n}`
    const account = makeAccount({
        connections: [
            makeConn({ id: stremioId }),
            makeConn({ id: nuvioId, platform: 'nuvio', credentials: { email: 'n@example.com', profileId: 'p1' }, lastError: 'Nuvio push failed (500)', lastErrorAt: T0 }),
        ],
        primaryConnectionId: stremioId,
    })
    resetCtl([account], {
        liveStates: {
            [account.id]: {
                [stremioId]: staleLiveEntry(),
                [nuvioId]: { ...staleLiveEntry(), lastError: 'Nuvio push failed (500)' },
            },
        },
        absorb: async (acct) => ({
            changed: true, addons: acct.addons,
            failedReadConnIds: new Set(), failedReads: new Map(),
            reads: [{ connectionId: nuvioId }], propagateDeletions: false, deletionConnIds: new Set(),
        }),
        reconcile: async () => ({
            synced: true, changes: [],
            connectionStates: {
                [nuvioId]: { status: 'active', lastError: null, lastErrorAt: null, lastSync: Date.now(), consecutiveFailures: 0, skipCyclesRemaining: 0 },
            },
            connectionOutcomes: { [nuvioId]: { outcome: 'written' } },
        }),
    })

    await syncAccount(account.id, true, 'user')
    await flush()

    const acc = accountOf(account.id)
    assertAccountCleared(acc)
    assertConnCleared(connOf(acc, stremioId))
    assertConnCleared(connOf(acc, nuvioId))

    const persisted = lastPersistedAccount(account.id)
    assertAccountCleared(persisted)
    assertConnCleared(connOf(persisted, nuvioId))

    assert.equal(ctl().liveStates[account.id][nuvioId].lastError, null)
    assert.equal(ctl().liveStates[account.id][nuvioId].status, 'active')
})

test('mixed reconciler outcomes: confirmed Hydra clears, backoff-skipped Hydra keeps its error', async () => {
    const n = ++seq
    const stremioId = `stremio-${n}`
    const hydraOk = `hydra-ok-${n}`
    const hydraSkip = `hydra-skip-${n}`
    const account = makeAccount({
        connections: [
            makeConn({ id: stremioId }),
            makeConn({ id: hydraOk, platform: 'hydra', connectionType: 'hydra-outbound', credentials: {}, lastError: 'Hydra push failed (502)', lastErrorAt: T0 }),
            makeConn({ id: hydraSkip, platform: 'hydra', connectionType: 'hydra-outbound', credentials: {}, lastError: 'Hydra push failed (502)', lastErrorAt: T0 }),
        ],
        primaryConnectionId: stremioId,
    })
    resetCtl([account], {
        absorb: async (acct) => ({
            changed: true, addons: acct.addons,
            failedReadConnIds: new Set(), failedReads: new Map(),
            reads: [], propagateDeletions: false, deletionConnIds: new Set(),
        }),
        reconcile: async () => ({
            synced: true, changes: [],
            connectionStates: {
                [hydraOk]: { status: 'active', lastError: null, lastErrorAt: null, lastSync: Date.now(), consecutiveFailures: 0, skipCyclesRemaining: 0 },
                // The server's real backoff shape: still errored with the failure
                // message, skipped only because the retry is deferred.
                [hydraSkip]: { status: 'error', lastError: 'Hydra push failed (502)', lastErrorAt: T0, lastSync: T0, consecutiveFailures: 3, skipCyclesRemaining: 2 },
            },
            connectionOutcomes: {
                [hydraOk]: { outcome: 'unchanged' },
                [hydraSkip]: { outcome: 'skipped', reason: 'backoff' },
            },
        }),
    })

    await syncAccount(account.id, true, 'user')
    await flush()

    const acc = accountOf(account.id)
    assertConnCleared(connOf(acc, stremioId))
    assertConnCleared(connOf(acc, hydraOk))
    const skipped = connOf(acc, hydraSkip)
    assert.equal(skipped.status, 'error')
    assert.equal(skipped.lastError, 'Hydra push failed (502)')

    const persisted = lastPersistedAccount(account.id)
    assertConnCleared(connOf(persisted, hydraOk))
    assert.equal(connOf(persisted, hydraSkip).lastError, 'Hydra push failed (502)')
    assert.equal(connOf(persisted, hydraSkip).status, 'error')
})

test('a successful read followed by a failed per-login Stremio write shows the fresh failure live and persisted; the written sibling stays cleared', async () => {
    const n = ++seq
    const primaryId = `stremio-primary-${n}`
    const secondaryId = `stremio-secondary-${n}`
    const WRITE_FAIL = 'Stremio write blocked (403)'
    const account = makeAccount({
        connections: [
            makeConn({ id: primaryId }),
            makeConn({ id: secondaryId, credentials: { authKey: 'sealed-secondary', email: 'b@example.com' } }),
        ],
        primaryConnectionId: primaryId,
    })
    resetCtl([account], {
        liveStates: {
            [account.id]: {
                [primaryId]: staleLiveEntry(),
                [secondaryId]: staleLiveEntry(),
            },
        },
        // A non-transient, non-auth failure on the canonical login only; the
        // secondary login's own write is confirmed.
        pushStremio: async () => ({
            written: [secondaryId],
            failed: [{ connectionId: primaryId, error: new Error(WRITE_FAIL), isPrimary: true }],
        }),
    })

    await syncAccount(account.id, true, 'user')
    await flush()
    // The correction may patch the live store after the persisted write; give
    // any ordered live patch its chance to land before judging.
    await waitFor(() => ctl().liveStates[account.id]?.[primaryId]?.lastError === WRITE_FAIL)

    const acc = accountOf(account.id)
    // Persisted: the primary login carries the fresh write failure...
    const primary = connOf(acc, primaryId)
    assert.equal(primary.status, 'error')
    assert.equal(primary.lastError, WRITE_FAIL)
    assert.ok((primary.lastErrorAt ?? 0) > T0, `expected fresh persisted lastErrorAt, got ${primary.lastErrorAt}`)
    // ...live: the healthy entry created by the successful read must be
    // replaced by that same fresh failure, not left showing active/clean.
    const livePrimary = ctl().liveStates[account.id][primaryId]
    assert.equal(livePrimary.status, 'error')
    assert.equal(livePrimary.lastError, WRITE_FAIL)
    assert.ok((livePrimary.lastErrorAt ?? 0) > T0, `expected fresh live lastErrorAt, got ${livePrimary.lastErrorAt}`)
    assert.ok((livePrimary.consecutiveFailures ?? 0) >= 1)

    // The sibling login whose write actually landed stays cleared everywhere.
    assertConnCleared(connOf(acc, secondaryId))
    const liveSecondary = ctl().liveStates[account.id][secondaryId]
    assert.equal(liveSecondary.status, 'active')
    assert.equal(liveSecondary.lastError, null)

    const persisted = lastPersistedAccount(account.id)
    assert.equal(connOf(persisted, primaryId).lastError, WRITE_FAIL)
    assert.equal(connOf(persisted, primaryId).status, 'error')
    assertConnCleared(connOf(persisted, secondaryId))
})

test('a skipped active/null Hydra reconciler response does not clear the existing live failure', async () => {
    const n = ++seq
    const stremioId = `stremio-${n}`
    const hydraSkip = `hydra-skip-${n}`
    const account = makeAccount({
        connections: [
            makeConn({ id: stremioId }),
            makeConn({ id: hydraSkip, platform: 'hydra', connectionType: 'hydra-outbound', credentials: {}, lastError: 'Hydra push failed (502)', lastErrorAt: T0 }),
        ],
        primaryConnectionId: stremioId,
    })
    resetCtl([account], {
        liveStates: {
            [account.id]: {
                [stremioId]: staleLiveEntry(),
                [hydraSkip]: { ...staleLiveEntry(), lastError: 'Hydra push failed (502)', consecutiveFailures: 3 },
            },
        },
        absorb: async (acct) => ({
            changed: true, addons: acct.addons,
            failedReadConnIds: new Set(), failedReads: new Map(),
            reads: [], propagateDeletions: false, deletionConnIds: new Set(),
        }),
        reconcile: async () => ({
            synced: true, changes: [],
            // A skipped pass may report a benign active/null state; that is not
            // a confirmed success and must not retire the recorded failure.
            connectionStates: {
                [hydraSkip]: { status: 'active', lastError: null, lastErrorAt: null, lastSync: T0, consecutiveFailures: 0, skipCyclesRemaining: 3 },
            },
            connectionOutcomes: { [hydraSkip]: { outcome: 'skipped', reason: 'backoff' } },
        }),
    })

    await syncAccount(account.id, true, 'user')
    await flush()

    const acc = accountOf(account.id)
    const skipped = connOf(acc, hydraSkip)
    assert.equal(skipped.status, 'error')
    assert.equal(skipped.lastError, 'Hydra push failed (502)')
    // The live entry the UI prefers must keep the failure too.
    const live = ctl().liveStates[account.id][hydraSkip]
    assert.equal(live.status, 'error')
    assert.equal(live.lastError, 'Hydra push failed (502)')

    const persisted = lastPersistedAccount(account.id)
    assert.equal(connOf(persisted, hydraSkip).status, 'error')
    assert.equal(connOf(persisted, hydraSkip).lastError, 'Hydra push failed (502)')

    // The read-confirmed Stremio sibling still clears live and persisted.
    assertConnCleared(connOf(acc, stremioId))
    assert.equal(ctl().liveStates[account.id][stremioId].lastError, null)
    assert.equal(ctl().liveStates[account.id][stremioId].status, 'active')
})

test('a passive sync does not erase a newer occurrence of the same error during its read', async () => {
    const account = makeAccount()
    const id = account.primaryConnectionId
    const newer = T0 + 1
    resetCtl([account], {
        liveStates: { [account.id]: { [id]: staleLiveEntry() } },
        getAddons: async () => {
            const latest = structuredClone(account)
            latest.lastErrorAt = newer
            connOf(latest, id).lastErrorAt = newer
            ctl().accounts = [latest]
            ctl().liveStates[account.id][id].lastErrorAt = newer
            return [makeAddon()]
        },
    })
    await syncAccount(account.id, false, 'passive')
    await flush()
    assert.equal(accountOf(account.id).lastErrorAt, newer)
    assert.equal(connOf(accountOf(account.id), id).lastErrorAt, newer)
    assert.equal(ctl().liveStates[account.id][id].lastErrorAt, newer)
    assert.equal(connOf(lastPersistedAccount(account.id), id).lastError, WAF)
})
