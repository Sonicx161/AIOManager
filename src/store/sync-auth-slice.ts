// Light auth mirror for the login gate. The gate and LoginPage read identity
// from here instead of importing the sync engine; syncStore publishes its real
// auth into it once loaded, and the persisted 'aioman-sync' payload is read
// synchronously so a returning user's id/avatar is available before hydration.
import { create } from 'zustand'
import { readIdentityProfile, scopedPersistedAvatar } from './sync-store-helpers'

export interface SyncAuthState {
    id: string
    password: string
    name: string
    avatar: string | null
    isAuthenticated: boolean
}

const PERSIST_KEY = 'aioman-sync'

function readPersistedAuth(): SyncAuthState {
    const identity = readIdentityProfile()
    let persisted: Partial<SyncAuthState> | undefined
    try {
        const raw = localStorage.getItem(PERSIST_KEY)
        persisted = raw ? (JSON.parse(raw) as { state?: { auth?: Partial<SyncAuthState> } })?.state?.auth : undefined
    } catch {
        persisted = undefined
    }
    return {
        id: persisted?.id ?? '',
        password: '',
        name: persisted?.name ?? identity.name,
        avatar: scopedPersistedAvatar(persisted, identity, identity.avatar),
        isAuthenticated: persisted?.isAuthenticated === true,
    }
}

interface SyncAuthSlice {
    auth: SyncAuthState
}

export const useSyncAuth = create<SyncAuthSlice>(() => ({ auth: readPersistedAuth() }))
