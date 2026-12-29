import { triggerSync } from '@/lib/sync-trigger'
import { Profile } from '@/types/profile'
import localforage from 'localforage'
import { create } from 'zustand'
import { captureSyncOwnership, type SyncOwnership } from './sync-store-helpers'

const STORAGE_KEY = 'aioman:profiles'
const DELETED_KEY = 'aioman:deleted-profiles'

let _profileQueue: Promise<void> = Promise.resolve()
const enqueue = <T,>(op: () => Promise<T>): Promise<T> => {
    const p = _profileQueue.then(op)
    _profileQueue = p.then(() => {}, () => {})
    return p
}

function profileTs(p: Profile): number {
    const t = new Date(p.updatedAt as unknown as string).getTime()
    return Number.isFinite(t) ? t : 0
}

function coerceProfile(p: Profile): Profile {
    return { ...p, createdAt: new Date(p.createdAt), updatedAt: new Date(p.updatedAt) }
}

interface ProfileState {
    profiles: Profile[]
    loading: boolean
    error: string | null

    initialize: () => Promise<void>
    createProfile: (name: string, description?: string, color?: string) => Promise<Profile>
    updateProfile: (id: string, updates: Partial<Omit<Profile, 'id' | 'createdAt'>>) => Promise<void>
    deleteProfile: (id: string) => Promise<void>
    reorderProfiles: (newOrder: Profile[]) => Promise<void>
    importProfiles: (profiles: Profile[], ownership?: SyncOwnership) => Promise<void>
    reset: () => void
}

export const useProfileStore = create<ProfileState>((set, get) => ({
    profiles: [],
    loading: false,
    error: null,

    initialize: () => enqueue(async () => {
        set({ loading: true })
        try {
            const stored = await localforage.getItem<Profile[]>(STORAGE_KEY)
            if (stored) {
                const parsed = stored.map(p => ({
                    ...p,
                    createdAt: new Date(p.createdAt),
                    updatedAt: new Date(p.updatedAt)
                }))
                set({ profiles: parsed })
            }
        } catch (err) {
            if (import.meta.env.DEV) console.error('Failed to load profiles:', err)
            set({ error: 'Failed to load profiles' })
        } finally {
            set({ loading: false })
        }
    }),

    createProfile: (name: string, description?: string, color?: string) => enqueue(async () => {
        const newProfile: Profile = {
            id: crypto.randomUUID(),
            name,
            description,
            color,
            createdAt: new Date(),
            updatedAt: new Date()
        }

        const updated = [...get().profiles, newProfile]
        try {
            await localforage.setItem(STORAGE_KEY, updated)
        } catch (err) {
            if (import.meta.env.DEV) console.error('[ProfileStore] Failed to persist createProfile:', err)
            throw new Error('Failed to save profile. Please try again.')
        }
        set({ profiles: updated, error: null })
        triggerSync()

        return newProfile
    }),

    updateProfile: (id: string, updates: Partial<Omit<Profile, 'id' | 'createdAt'>>) => enqueue(async () => {
        const updated = get().profiles.map(p =>
            p.id === id
                ? { ...p, ...updates, updatedAt: new Date() }
                : p
        )
        try {
            await localforage.setItem(STORAGE_KEY, updated)
        } catch (err) {
            if (import.meta.env.DEV) console.error('[ProfileStore] Failed to persist updateProfile:', err)
            throw new Error('Failed to save profile. Please try again.')
        }
        set({ profiles: updated, error: null })
        triggerSync()
    }),

    deleteProfile: (id: string) => enqueue(async () => {
        const updated = get().profiles.filter(p => p.id !== id)
        try {
            await localforage.setItem(STORAGE_KEY, updated)
            const deleted = await localforage.getItem<string[]>(DELETED_KEY) || []
            if (!deleted.includes(id)) {
                deleted.push(id)
                await localforage.setItem(DELETED_KEY, deleted)
            }
        } catch (err) {
            if (import.meta.env.DEV) console.error('[ProfileStore] Failed to persist deleteProfile:', err)
            throw new Error('Failed to delete profile. Please try again.')
        }
        set({ profiles: updated, error: null })
        triggerSync()
    }),

    // Publishes the caller's array by design; the queue only guarantees it
    // cannot clobber a concurrent create's persistence order (the caller's
    // array remains its own snapshot - no merge is invented here).
    reorderProfiles: (newOrder: Profile[]) => enqueue(async () => {
        try {
            await localforage.setItem(STORAGE_KEY, newOrder)
        } catch (err) {
            if (import.meta.env.DEV) console.error('[ProfileStore] Failed to persist reorderProfiles:', err)
            throw new Error('Failed to save profile order. Please try again.')
        }
        set({ profiles: newOrder, error: null })
        triggerSync()
    }),

    importProfiles: (profilesToImport: Profile[], ownership?: SyncOwnership) => {
        const own = ownership ?? captureSyncOwnership()
        return enqueue(async () => {
            let deletedIds: string[] = []
            try {
                deletedIds = await localforage.getItem<string[]>(DELETED_KEY) || []
            } catch (err) {
                if (import.meta.env.DEV) console.error('[ProfileStore] Failed to read deleted profiles:', err)
                throw new Error('Failed to import profiles. Please try again.')
            }
            // The tombstone read and the write both span awaits: re-verify before the
            // dispatch and after it, so a mid-import switch writes and publishes nothing.
            own.assert()
            const deletedSet = new Set(deletedIds)

            // Dedupe batch by id: first-occurrence order, greater ts wins, tie later wins.
            const deduped = new Map<string, Profile>()
            if (Array.isArray(profilesToImport)) {
                for (const p of profilesToImport) {
                    if (!p || typeof p.id !== 'string' || !p.id) continue
                    const existing = deduped.get(p.id)
                    if (!existing || profileTs(p) >= profileTs(existing)) deduped.set(p.id, p)
                }
            }

            const merged = [...get().profiles]
            const indexById = new Map(merged.map((p, i) => [p.id, i]))
            let changed = false
            for (const incoming of deduped.values()) {
                if (deletedSet.has(incoming.id)) continue // tombstones are absolute
                const idx = indexById.get(incoming.id)
                if (idx !== undefined) {
                    if (profileTs(incoming) > profileTs(merged[idx])) {
                        merged[idx] = coerceProfile(incoming)
                        changed = true
                    }
                } else {
                    indexById.set(incoming.id, merged.length)
                    merged.push(coerceProfile(incoming))
                    changed = true
                }
            }

            if (!changed) return

            own.assert()
            try {
                await localforage.setItem(STORAGE_KEY, merged)
            } catch (err) {
                if (import.meta.env.DEV) console.error('[ProfileStore] Failed to persist importProfiles:', err)
                throw new Error('Failed to import profiles. Please try again.')
            }
            own.assert()
            set({ profiles: merged, error: null })
            triggerSync()
        })
    },

    reset: () => {
        set({ profiles: [], loading: false, error: null })
        localforage.removeItem(STORAGE_KEY)
    }
}))
