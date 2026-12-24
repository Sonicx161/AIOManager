// One resolved workspace target for the Jellyfin control-plane cards: the
// sealed token, a client, the detected product and (for facades) the addon
// uuid plus whatever config password the vault actually holds.
import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useAuthStore } from '@/store/authStore'
import { decrypt } from '@/lib/crypto'
import { createJellyfinClient } from '@/lib/jellyfin/client'
import { openJellyfinSecret, type JellyfinSecret } from '@/lib/jellyfin/connection-data'
import type { JellyfinClient, JellyfinUser } from '@/lib/jellyfin/types'
import { facadeTargetFromBaseUrl, synthesizedFacadeTarget, workspaceProduct, type FacadeTarget, type WorkspaceProduct } from '@/lib/jellyfin/workspace-control'
import { collectInstalledAIOStreamsFacadeCandidates, fetchAIOStreamsUser, findAIOStreamsFacadeCandidates, getStoredAIOStreamsPassword } from '@/lib/aiostreams-utils'
import { summarizeAIOStreamsProfiles } from '@/lib/jellyfin/workspace-control'
import { useAccountStore } from '@/store/accountStore'
import { getStoredAIOMetadataPassword, getStoredAIOMetadataAddonPassword } from '@/lib/aiometadata-utils'
import type { Connection } from '@/types/connection'

export interface WorkspaceFacade extends FacadeTarget {
    configPassword: string | null
    addonPassword: string | null
}

export interface JellyfinWorkspace {
    connection: Connection
    product: WorkspaceProduct
    secret: JellyfinSecret | null
    client: JellyfinClient | null
    facade: WorkspaceFacade | null
    user: JellyfinUser | null
    isAdmin: boolean
    unlocked: boolean
}

export function isAdministrator(user: JellyfinUser | null): boolean {
    const policy = user && typeof user.Policy === 'object' && user.Policy !== null ? user.Policy as Record<string, unknown> : undefined
    return policy?.IsAdministrator === true
}

export function useJellyfinWorkspace(connection: Connection, accountId?: string): JellyfinWorkspace {
    const encryptionKey = useAuthStore(state => state.encryptionKey)
    const [secret, setSecret] = useState<JellyfinSecret | null>(null)

    useEffect(() => {
        let cancelled = false
        setSecret(null)
        if (!encryptionKey || !connection.credentials?.jellyfin) return
        void openJellyfinSecret(connection, value => decrypt(value, encryptionKey)).then(next => {
            if (!cancelled) setSecret(next)
        }).catch(() => { if (!cancelled) setSecret(null) })
        return () => { cancelled = true }
    }, [connection, encryptionKey])

    const product = workspaceProduct(connection.mediaServer?.product)
    const client = useMemo(() => secret ? createJellyfinClient(secret.baseUrl, { deviceId: secret.deviceId }) : null, [secret])

    const accounts = useAccountStore(state => state.accounts)
    // Several AIOStreams instances can share one host (one uuid each). The
    // Jellyfin login belongs to the instance whose config profile roster
    // exactly matches the server's user names; resolve it read-only, once.
    const rootCandidateKey = useMemo(() => {
        if (!secret || product !== 'aiostreams' || facadeTargetFromBaseUrl(secret.baseUrl, product)) return ''
        let origin = ''
        try { origin = new URL(secret.baseUrl).origin } catch { return '' }
        const own = (accountId ? accounts.find(account => account.id === accountId) : undefined)
            ?? accounts.find(account => account.connections?.some(c => c.id === connection.id))
        return [...new Set(findAIOStreamsFacadeCandidates(origin, own?.addons ?? []).map(c => c.uuid))].join(',')
    }, [secret, product, accounts, accountId, connection.id])
    const [resolvedUuid, setResolvedUuid] = useState<string | null>(null)
    useEffect(() => {
        setResolvedUuid(null)
        if (!client || !secret || product !== 'aiostreams') return
        const uuids = rootCandidateKey ? rootCandidateKey.split(',').filter(Boolean) : []
        if (uuids.length <= 1) return
        let cancelled = false
        void (async () => {
            let origin = ''
            try { origin = new URL(secret.baseUrl).origin } catch { return }
            const jfUsers = await client.listUsers(secret.accessToken).catch(() => null)
            if (!jfUsers || cancelled) return
            const jfNames = new Set(jfUsers.map(u => (u.Name || '').trim().toLowerCase()).filter(Boolean))
            if (jfNames.size === 0) return
            const matched: string[] = []
            for (const uuid of uuids) {
                if (cancelled) return
                const pw = getStoredAIOStreamsPassword(origin, uuid)
                if (!pw) continue
                try {
                    const data = (await fetchAIOStreamsUser(origin, uuid, pw, { raw: true })).userData
                    const names = new Set(summarizeAIOStreamsProfiles(data).map(p => (p.name || '').trim().toLowerCase()).filter(Boolean))
                    if (names.size === jfNames.size && [...jfNames].every(name => names.has(name))) matched.push(uuid)
                } catch { /* wrong instance or unreadable config: not a match */ }
            }
            if (!cancelled && matched.length === 1) setResolvedUuid(matched[0])
        })()
        return () => { cancelled = true }
    }, [client, secret, product, rootCandidateKey])
    const facade = useMemo((): WorkspaceFacade | null => {
        if (!secret || !encryptionKey) return null
        let target: FacadeTarget | null = facadeTargetFromBaseUrl(secret.baseUrl, product)
        if (!target && product === 'aiostreams') {
            // Root-mounted /jellyfin: synthesize from this account's AIOStreams
            // addon (or vault entry) for the same origin, else any installed one.
            let origin = ''
            try { origin = new URL(secret.baseUrl).origin } catch { origin = '' }
            if (origin) {
                const own = (accountId ? accounts.find(account => account.id === accountId) : undefined)
                    ?? accounts.find(account => account.connections?.some(c => c.id === connection.id))
                const ownCandidates = findAIOStreamsFacadeCandidates(origin, own?.addons ?? [])
                target = synthesizedFacadeTarget(secret.baseUrl, product, ownCandidates)
                    ?? synthesizedFacadeTarget(secret.baseUrl, product, collectInstalledAIOStreamsFacadeCandidates(origin))
                if (!target && resolvedUuid && ownCandidates.some(c => c.uuid === resolvedUuid)) {
                    target = { kind: 'aiostreams', serverBaseUrl: origin, uuid: resolvedUuid }
                }
            }
        }
        if (!target) return null
        const configPassword = target.kind === 'aiostreams'
            ? getStoredAIOStreamsPassword(target.serverBaseUrl, target.uuid)
            : getStoredAIOMetadataPassword(target.serverBaseUrl, target.uuid)
        const addonPassword = target.kind === 'aiometadata' ? getStoredAIOMetadataAddonPassword(target.serverBaseUrl, target.uuid) : null
        return { ...target, configPassword, addonPassword }
    }, [secret, product, encryptionKey, accounts, connection.id, accountId, resolvedUuid])

    const userQuery = useQuery({
        queryKey: ['jellyfin-workspace-user', connection.id, secret?.userId ?? '', secret?.accessToken ?? ''],
        enabled: !!client && !!secret,
        staleTime: 60_000,
        queryFn: ({ signal }) => client!.getUser(secret!.accessToken, secret!.userId, signal),
    })
    const user = userQuery.data ?? null


    // Stable identity while nothing changed: a panel keystroke must not hand
    // every card a new workspace object.
    return useMemo(() => ({
        connection,
        product,
        secret,
        client,
        facade,
        user,
        isAdmin: isAdministrator(user),
        unlocked: !!encryptionKey,
    }), [connection, product, secret, client, facade, user, encryptionKey])
}
