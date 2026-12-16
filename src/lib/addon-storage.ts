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
const writeOptions = (): Pick<ChunkWriteOptions<SavedAddon>, 'scope'> | undefined =>
  _workspaceScope ? { scope: _workspaceScope } : undefined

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

export async function loadAddonLibrary(kv?: ChunkStorageKV): Promise<Record<string, SavedAddon>> {
  return (await loadAddonLibraryWithStatus(kv)).library
}

export async function saveAddonLibrary(
  library: Record<string, SavedAddon>,
  kv?: ChunkStorageKV
): Promise<void> {
  // A corrupt read must never be persisted as an empty (or partial) library.
  if (_corruptReadBlocked) return
  try {
    await libraryStoreFor(kv ?? await defaultKV()).save(Object.values(library), writeOptions())
  } catch (error) {
    if (import.meta.env.DEV) console.error('Failed to save addon library to storage:', error)
    throw new Error('Failed to save addon library')
  }
}

export async function clearAddonLibrary(kv?: ChunkStorageKV): Promise<void> {
  await libraryStoreFor(kv ?? await defaultKV()).clear(writeOptions())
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

export async function saveAccountAddonStates(
  states: Record<string, AccountAddonState>
): Promise<void> {
  try {
    await (await defaultKV()).setItem(STORAGE_KEYS.ACCOUNT_ADDONS, states)
  } catch (error) {
    if (import.meta.env.DEV) console.error('Failed to save account addon states to storage:', error)
    throw new Error('Failed to save account addon states')
  }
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
