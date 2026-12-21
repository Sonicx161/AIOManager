import type { SavedAddon, AccountAddonState } from '@/types/saved-addon'
import { STORAGE_KEYS } from '@/types/saved-addon'
import {
  createChunkedRecords,
  type ChunkStorageKV,
  type ChunkedRecords,
  type ChunkWriteOptions,
} from './chunked-record-storage'

// localforage loads on first use so the chunking core stays importable in plain Node.
let _kv: ChunkStorageKV | null = null
async function defaultKV(): Promise<ChunkStorageKV> {
  if (!_kv) {
    const { default: localforage } = await import('localforage')
    _kv = localforage
  }
  return _kv
}

// Registered by the addon store so every library write is fenced to the workspace
// it started in, even when a switch lands between two chunk writes.
let _workspaceScope: (() => string) | null = null
export function setAddonStorageScope(scope: (() => string) | null): void {
  _workspaceScope = scope
}

// The addon store binds a revision to the exact library snapshot it published, so
// an unchanged library save can skip every storage read and write.
let _libraryRevision: ((library: Record<string, SavedAddon>) => unknown) | null = null
export function setAddonLibraryRevisionSource(
  source: ((library: Record<string, SavedAddon>) => unknown) | null
): void {
  _libraryRevision = source
}

const writeOptions = (
  library?: Record<string, SavedAddon>,
  extra?: ChunkWriteOptions<SavedAddon>
): ChunkWriteOptions<SavedAddon> | undefined => {
  const merged: ChunkWriteOptions<SavedAddon> = { ...extra }
  if (_workspaceScope) merged.scope = _workspaceScope
  // A partial save cannot prove the whole snapshot reached disk, so it must not
  // claim the snapshot revision and mask a later full save. Never replace a
  // revision the caller passed explicitly.
  const revision = library && !merged.dirtyIds ? _libraryRevision?.(library) : undefined
  if (revision !== undefined && merged.revision === undefined) merged.revision = revision
  return Object.keys(merged).length > 0 ? merged : undefined
}

// A corrupt chunked read leaves the real library unreadable: until a sync,
// import or reset resolves it, no save may publish an empty library over it.
let _corruptReadBlocked = false
export function setAddonLibraryCorruptRead(blocked: boolean): void {
  _corruptReadBlocked = blocked
}

export const LEGACY_ADDON_LIBRARY_KEY = STORAGE_KEYS.ADDON_LIBRARY
export const ADDON_LIBRARY_STORAGE_PREFIX = 'aioman:addon-library:v2'
export const ADDON_LIBRARY_INDEX_KEY = `${ADDON_LIBRARY_STORAGE_PREFIX}:index`
export const ADDON_LIBRARY_ITEM_PREFIX = `${ADDON_LIBRARY_STORAGE_PREFIX}:item:`
const ADDON_LIBRARY_VERSION = 2

const reviveSavedAddon = (raw: unknown): SavedAddon | null => {
  if (!raw || typeof raw !== 'object') return null
  const savedAddon = raw as SavedAddon
  if (typeof savedAddon.id !== 'string' || !savedAddon.id) return null
  return {
    ...savedAddon,
    createdAt: new Date(savedAddon.createdAt),
    updatedAt: new Date(savedAddon.updatedAt),
    lastUsed: savedAddon.lastUsed ? new Date(savedAddon.lastUsed) : undefined,
  }
}

const parseLegacyLibrary = (raw: unknown): SavedAddon[] | null => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const values: SavedAddon[] = []
  for (const value of Object.values(raw as Record<string, unknown>)) {
    const revived = reviveSavedAddon(value)
    if (revived) values.push(revived)
  }
  return values
}

const libraryStores = new WeakMap<object, ChunkedRecords<SavedAddon>>()
function libraryStoreFor(kv: ChunkStorageKV): ChunkedRecords<SavedAddon> {
  let store = libraryStores.get(kv as object)
  if (!store) {
    store = createChunkedRecords<SavedAddon>({
      kv,
      indexKey: ADDON_LIBRARY_INDEX_KEY,
      itemPrefix: ADDON_LIBRARY_ITEM_PREFIX,
      legacyKey: LEGACY_ADDON_LIBRARY_KEY,
      version: ADDON_LIBRARY_VERSION,
      idOf: addon => addon.id,
      revive: reviveSavedAddon,
      parseLegacy: parseLegacyLibrary,
    })
    libraryStores.set(kv as object, store)
  }
  return store
}

export interface AddonLibraryLoad {
  library: Record<string, SavedAddon>
  // A v2 index existed but a record was missing, unreadable or mismatched, and no
  // legacy monolith rescued it. Callers must not treat this as an empty library.
  corruptRead: boolean
}

export async function loadAddonLibraryWithStatus(kv?: ChunkStorageKV): Promise<AddonLibraryLoad> {
  try {
    const { values, corrupt } = await libraryStoreFor(kv ?? await defaultKV()).loadWithStatus()
    const library: Record<string, SavedAddon> = {}
    for (const savedAddon of values ?? []) library[savedAddon.id] = savedAddon
    return { library, corruptRead: corrupt && !values }
  } catch (error) {
    if (import.meta.env.DEV) console.error('Failed to load addon library from storage:', error)
    return { library: {}, corruptRead: false }
  }
}

export async function saveAddonLibrary(
  library: Record<string, SavedAddon>,
  kv?: ChunkStorageKV,
  options?: ChunkWriteOptions<SavedAddon>
): Promise<void> {
  // A corrupt read must never be persisted as an empty (or partial) library.
  if (_corruptReadBlocked) return
  try {
    await libraryStoreFor(kv ?? await defaultKV()).save(Object.values(library), writeOptions(library, options))
  } catch (error) {
    if (import.meta.env.DEV) console.error('Failed to save addon library to storage:', error)
    throw new Error('Failed to save addon library')
  }
}

export async function clearAddonLibrary(kv?: ChunkStorageKV): Promise<boolean> {
  return libraryStoreFor(kv ?? await defaultKV()).clear(writeOptions())
}

// Debounced library save owned by the storage layer: it captures the workspace (and
// any caller fence) when armed, and drops the write if either moved before it fires.
let _debounceTimer: ReturnType<typeof setTimeout> | null = null

export interface AddonLibrarySaveSchedule {
  delayMs?: number
  kv?: ChunkStorageKV
  fence?: () => boolean
}

export function scheduleAddonLibrarySave(
  read: () => Record<string, SavedAddon>,
  options: AddonLibrarySaveSchedule = {}
): void {
  cancelAddonLibrarySave()
  if (_corruptReadBlocked) return
  const workspace = _workspaceScope ? _workspaceScope() : null
  _debounceTimer = setTimeout(async () => {
    _debounceTimer = null
    if (workspace !== null && _workspaceScope && _workspaceScope() !== workspace) return
    if (options.fence && !options.fence()) return
    try {
      await saveAddonLibrary(read(), options.kv)
    } catch (err) {
      if (import.meta.env?.DEV) console.error('[AddonStore] Debounced save failed:', err)
    }
  }, options.delayMs ?? 500)
}

export function cancelAddonLibrarySave(): void {
  if (_debounceTimer) {
    clearTimeout(_debounceTimer)
    _debounceTimer = null
  }
}

export function hasPendingAddonLibrarySave(): boolean {
  return _debounceTimer !== null
}

export async function loadAccountAddonStates(): Promise<
  Record<string, AccountAddonState>
> {
  try {
    const stored = await (await defaultKV()).getItem<Record<string, AccountAddonState>>(
      STORAGE_KEYS.ACCOUNT_ADDONS
    )

    if (!stored) {
      return {}
    }

    const states: Record<string, AccountAddonState> = {}
    for (const [id, state] of Object.entries(stored)) {
      states[id] = {
        ...state,
        lastSync: new Date(state.lastSync),
        installedAddons: state.installedAddons.map((addon) => ({
          ...addon,
          installedAt: new Date(addon.installedAt),
        })),
      }
    }

    return states
  } catch (error) {
    if (import.meta.env.DEV) console.error('Failed to load account addon states from storage:', error)
    return {}
  }
}

let _accountStatesTimer: ReturnType<typeof setTimeout> | null = null
let _pendingAccountStates: Record<string, AccountAddonState> | null = null
let _pendingAccountStatesFence: (() => boolean) | null = null
// A reset invalidates snapshots queued before it, even ones already in the write
// chain, and reset() awaits that chain so its delete is the last word.
let _accountStatesEpoch = 0
let _accountWriteChain: Promise<void> = Promise.resolve()

async function writeAccountAddonStates(states: Record<string, AccountAddonState>, epoch: number): Promise<void> {
  if (epoch !== _accountStatesEpoch) return
  try {
    await (await defaultKV()).setItem(STORAGE_KEYS.ACCOUNT_ADDONS, states)
  } catch (error) {
    if (import.meta.env.DEV) console.error('Failed to save account addon states to storage:', error)
    throw new Error('Failed to save account addon states')
  }
}

// A bulk sweep updates the map once per batch; the write itself is coalesced so
// the structured clone of the whole map runs at most once, not once per account.
// The fence is checked at write time, so a snapshot from a superseded session is
// dropped instead of landing in the next workspace's storage.
export function saveAccountAddonStates(states: Record<string, AccountAddonState>, fence?: () => boolean): void {
  const workspace = _workspaceScope ? _workspaceScope() : null
  _pendingAccountStates = states
  _pendingAccountStatesFence = () => {
    if (workspace !== null && _workspaceScope && _workspaceScope() !== workspace) return false
    return !fence || fence()
  }
  if (_accountStatesTimer) clearTimeout(_accountStatesTimer)
  _accountStatesTimer = setTimeout(() => { void flushAccountAddonStates() }, 300)
}

// The last scheduled snapshot wins: callers always pass the full merged map.
export async function flushAccountAddonStates(): Promise<void> {
  if (_accountStatesTimer) {
    clearTimeout(_accountStatesTimer)
    _accountStatesTimer = null
  }
  const pending = _pendingAccountStates
  const fence = _pendingAccountStatesFence
  _pendingAccountStates = null
  _pendingAccountStatesFence = null
  if (!pending || (fence && !fence())) return
  const epoch = _accountStatesEpoch
  const write = _accountWriteChain.then(() => writeAccountAddonStates(pending, epoch))
  _accountWriteChain = write.catch(() => {})
  await write
}

// reset() awaits this so a write that started before it cannot outlive its delete.
export function settleAccountAddonWrites(): Promise<void> {
  return _accountWriteChain
}

export function discardAccountAddonStates(): void {
  if (_accountStatesTimer) {
    clearTimeout(_accountStatesTimer)
    _accountStatesTimer = null
  }
  _pendingAccountStates = null
  _pendingAccountStatesFence = null
  _accountStatesEpoch++
}

if (typeof window !== 'undefined') {
  const flush = () => { void flushAccountAddonStates() }
  window.addEventListener('beforeunload', flush)
  window.addEventListener('pagehide', flush)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush()
  })
}

export function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url)

    const params = new URLSearchParams(parsed.search)
    const sortedParams = new URLSearchParams(
      Array.from(params.entries()).sort(([a], [b]) => a.localeCompare(b))
    )

    parsed.search = sortedParams.toString()
    let normalized = parsed.toString()

    if (normalized.endsWith('/')) {
      normalized = normalized.slice(0, -1)
    }

    return normalized.toLowerCase()
  } catch {
    return url.toLowerCase().replace(/\/$/, '')
  }
}
