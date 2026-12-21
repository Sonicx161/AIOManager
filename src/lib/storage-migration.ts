import { KEY_MAP, MIGRATION_KEY, migrateLocalStorageKeys } from './local-storage-migration'

export { migrateLocalStorageKeys } from './local-storage-migration'

const LOCALFORAGE_KEYS = [
    'stremio-manager:failover-rules',
    'stremio-manager:failover-rules:webhook',
    'stremio-manager:failover-deleted',
    'stremio-manager:failover-history',
    'stremio-manager:profiles',
    'stremio-manager:key-vault',
    'stremio-manager:latest-versions',
    'stremio-manager:account-addons',
    'stremio-manager:addon-library',
    'stremio-manager:accounts',
    'stremio-manager:accounts:backup',
    'stremio-manager:changelog',
    'stremio-manager:manifest-cache',
]

export async function migrateLocalforageKeys(): Promise<void> {
    if (typeof window === 'undefined') return
    if (localStorage.getItem(MIGRATION_KEY)) return

    const localStorageSuccess = migrateLocalStorageKeys()

    try {
        const { default: localforage } = await import('localforage')
        let localforageSuccess = true

        for (const oldKey of LOCALFORAGE_KEYS) {
            try {
                const value = await localforage.getItem(oldKey)
                if (value !== null) {
                    const newKey = KEY_MAP[oldKey]
                    if (newKey && (await localforage.getItem(newKey)) === null) {
                        await localforage.setItem(newKey, value)
                        await localforage.removeItem(oldKey)
                    }
                }
            } catch (error) {
                console.warn(`Failed to migrate localforage key ${oldKey} to ${KEY_MAP[oldKey] || '(unknown)'}:`, error)
                localforageSuccess = false
            }
        }

        if (localStorageSuccess && localforageSuccess) {
            try {
                localStorage.setItem(MIGRATION_KEY, '1')
            } catch (error) {
                console.warn('Failed to set migration flag:', error)
            }
        }
    } catch (error) {
        console.warn('Failed to load localforage:', error)
    }
}
