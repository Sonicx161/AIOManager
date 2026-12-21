// Account persistence: per-account records behind a tiny ordered index, so a
// one-field edit rewrites one record instead of the whole account list.
import type { Account } from '@/types/account'
import {
    createChunkedRecords,
    type ChunkStorageKV,
    type ChunkedRecords,
    type ChunkWriteOptions,
} from './chunked-record-storage.ts'

export const LEGACY_ACCOUNTS_KEY = 'aioman:accounts'
export const ACCOUNTS_STORAGE_PREFIX = 'aioman:accounts:v2'
export const ACCOUNTS_INDEX_KEY = `${ACCOUNTS_STORAGE_PREFIX}:index`
export const ACCOUNTS_ITEM_PREFIX = `${ACCOUNTS_STORAGE_PREFIX}:item:`
const ACCOUNTS_VERSION = 2

const isAccount = (value: unknown): value is Account => {
    if (!value || typeof value !== 'object') return false
    return typeof (value as { id?: unknown }).id === 'string' && (value as { id: string }).id.length > 0
}

const stores = new WeakMap<object, ChunkedRecords<Account>>()

function storeFor(kv: ChunkStorageKV): ChunkedRecords<Account> {
    let store = stores.get(kv as object)
    if (!store) {
        store = createChunkedRecords<Account>({
            kv,
            indexKey: ACCOUNTS_INDEX_KEY,
            itemPrefix: ACCOUNTS_ITEM_PREFIX,
            legacyKey: LEGACY_ACCOUNTS_KEY,
            version: ACCOUNTS_VERSION,
            idOf: account => account.id,
            parseLegacy: raw => Array.isArray(raw) ? raw.filter(isAccount) : null,
        })
        stores.set(kv as object, store)
    }
    return store
}

// A torn read falls back to a stale legacy list; treating it as clean would
// republish it over newer records, so saves stay blocked until a clean read.
let corruptReadBlocked = false

export function setAccountStorageCorruptRead(blocked: boolean): void {
    corruptReadBlocked = blocked
}

export function isAccountStorageCorruptRead(): boolean {
    return corruptReadBlocked
}

export interface AccountsLoad {
    accounts: Account[] | null
    corrupt: boolean
    legacy: boolean
}

async function readAccounts(kv: ChunkStorageKV) {
    const store = storeFor(kv)
    let status = await store.loadWithStatus()
    // A torn read is usually transient: the writer stored the record and only
    // the index commit is missing, so one more read can see the repaired index.
    if (status.corrupt) status = await store.loadWithStatus()
    corruptReadBlocked = status.corrupt
    return status
}

export async function loadAccountsWithStatus(kv: ChunkStorageKV): Promise<AccountsLoad> {
    const status = await readAccounts(kv)
    return { accounts: status.values, corrupt: status.corrupt, legacy: status.legacy }
}

// Null, never a stale legacy fallback, when the stored list is corrupt.
export const loadAccounts = async (kv: ChunkStorageKV): Promise<Account[] | null> => {
    const { accounts, corrupt } = await loadAccountsWithStatus(kv)
    return corrupt ? null : accounts
}

export const saveAccounts = async (
    kv: ChunkStorageKV,
    accounts: Account[],
    options?: ChunkWriteOptions<Account>,
): Promise<void> => {
    if (corruptReadBlocked) return
    await storeFor(kv).save(accounts, options)
}

export const clearAccounts = async (
    kv: ChunkStorageKV,
    options?: Pick<ChunkWriteOptions<Account>, 'scope' | 'authorized'>,
): Promise<void> => {
    const cleared = await storeFor(kv).clear(options)
    // An explicit reset is authoritative: it may replace a corrupt read, but
    // only after the clear actually ran (a fenced-out clear must keep saves blocked).
    if (cleared) corruptReadBlocked = false
}
