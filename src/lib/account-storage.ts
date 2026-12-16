// Account persistence: per-account records behind a tiny ordered index, so a
// one-field edit rewrites one record instead of the whole account list.
import type { Account } from '@/types/account'
import {
    createChunkedRecords,
    type ChunkStorageKV,
    type ChunkedRecords,
    type ChunkWriteOptions,
} from './chunked-record-storage'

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

export const loadAccounts = (kv: ChunkStorageKV): Promise<Account[] | null> => storeFor(kv).load()

export const saveAccounts = (
    kv: ChunkStorageKV,
    accounts: Account[],
    options?: ChunkWriteOptions<Account>,
): Promise<void> => storeFor(kv).save(accounts, options)

export const clearAccounts = (
    kv: ChunkStorageKV,
    options?: Pick<ChunkWriteOptions<Account>, 'scope' | 'authorized'>,
): Promise<void> => storeFor(kv).clear(options)
