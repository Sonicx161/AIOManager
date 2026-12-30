import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, m, useReducedMotion } from 'framer-motion'
import { Check, ChevronDown, Gamepad2, Globe, Loader2, Monitor, Play, Smartphone, Tablet, Tv, X } from 'lucide-react'
import { AnimatedRefreshIcon } from '@/components/ui/AnimatedIcons'
import { cn, maskNameLevel, openStremioDetail } from '@/lib/utils'
import { type ArtworkChrome } from '@/lib/artwork-color'
import { useTheme } from '@/contexts/ThemeContext'
import { useAuthStore } from '@/store/authStore'
import { useUIStore } from '@/store/uiStore'
import { decrypt } from '@/lib/crypto'
import { getPlatformEntry } from '@/lib/platform-registry'
import type { Account } from '@/types/account'
import type { Connection } from '@/types/connection'
import type { JellyfinRemoteDevice, JellyfinRemoteItemMatch, JellyfinRemotePlayItem } from '@/lib/jellyfin/types'
import { openJellyfinSecret } from '@/lib/jellyfin/connection-data'
import { MobileSheet } from '@/components/ui/mobile-sheet'
import { JellyfinProfilePicture } from '@/components/providers/JellyfinProfilePicture'
import { jellyfinProfileImageUrl } from '@/lib/connection-pictures/jellyfin-avatar'
import { createJellyfinClient, JellyfinError } from '@/lib/jellyfin/client'
import { PlayMenuError, describeNoAvailablePlayersDetail, describeNoAvailablePlayersToggle, describePlayError } from '@/lib/jellyfin/play-errors'
import { acquireSessionPanel } from '@/lib/jellyfin/session-hub'
import { dedupeRemoteDevicePairs, effectivePlayType, normalizeGuid, parsePlayItemId, remoteActionAttemptable, remoteActionCapability, remoteActionExplanation, remoteItemType, remoteProviderValues, sortRemoteDevices, sourceNativeItemId, waitForRemoteStart, type JellyfinRemoteAction } from '@/lib/jellyfin/remote-play'
import { identifyClient } from '@/lib/jellyfin/client-identity'
import {
    collectPlayPlatforms,
    findRememberedDevice,
    formatPlayTargetLabel,
    isAppDeepLinkId,
    loadRememberedTarget,
    normalizePlayType,
    nuvioDetailLink,
    openJellyfinWebDetail,
    openNuvioDetail,
    openStremioWebDetail,
    saveRememberedTarget,
    subscribeRememberedTarget,
    type RememberedPlayTarget,
} from '@/lib/play-targets'

export interface UniversalPlayItem {
    itemId: string
    type: string
    name?: string
    season?: number
    episode?: number
    tmdbId?: number
    sourceConnectionId?: string
    mediaTargets?: Array<{ connectionId: string; itemId: string }>
    /** IMDb/TMDB/provider id for app deep links when itemId is a server-native id. */
    externalId?: string
    /** Resume position in Jellyfin ticks (100 ns) for an unfinished title. */
    startPositionTicks?: number
}

export interface UniversalPlayButtonProps {
    item: UniversalPlayItem
    accounts: readonly Account[]
    artworkChrome?: ArtworkChrome | null
    variant?: 'hero' | 'bar'
    className?: string
    style?: CSSProperties
    disabled?: boolean
    ariaHidden?: boolean
    buttonRef?: Ref<HTMLButtonElement>
}

type PlayDevice = JellyfinRemoteDevice & { picture?: string }

interface ConnectionDevices {
    status: 'loading' | 'ready' | 'error'
    devices: PlayDevice[]
    silent: number
    error?: string
    /** Origin of the connection's server URL; shared by every profile on one facade. */
    serverOrigin?: string
}

interface PanelPosition {
    left: number
    top?: number
    bottom?: number
    width: number
    originX: number
    above: boolean
    maxHeight: number
}

const SENT_HOLD_MS = 1100
const PANEL_WIDTH = 360
const PANEL_GAP = 8
const PANEL_MAX_HEIGHT = 460
const PANEL_MIN_HEIGHT = 200
// Presence is re-read whenever the panel opens; this only collapses the
// same-tick seed + refresh reads, never a stale 30 s device list.
const DEVICE_CACHE_MS = 1_000
const RESOLVED_CACHE_MS = 60_000
const PREWARM_DEBOUNCE_MS = 100
const REMOTE_TIMEOUT_MS = 4000
const PANEL_OPEN_EVENT = 'aiomanager:play-panel-open'

/** Feedback identity ties a result to one action on one device, never to the row alone. */
function remoteFeedbackKey(action: JellyfinRemoteAction, connectionId: string, sessionId: string): string {
    return `${action}:${connectionId}:${sessionId}`
}

interface DeviceCacheEntry {
    devices: PlayDevice[]
    silent: number
    readAt: number
    serverOrigin?: string
}

// Module-scope caches survive title switches: opening Play for any title reuses them instead of re-polling.
const moduleDeviceCache = new Map<string, DeviceCacheEntry>()
const moduleDeviceInflight = new Map<string, Promise<DeviceCacheEntry>>()
const moduleResolvedCache = new Map<string, { match: JellyfinRemoteItemMatch; expires: number }>()
const moduleResolvedInflight = new Map<string, Promise<JellyfinRemoteItemMatch | null>>()
let playCacheGeneration = 0

/** Clears every module-scope Play cache (call on logout and account/workspace switch). */
export function clearPlayDeviceCache(): void {
    playCacheGeneration++
    moduleDeviceCache.clear()
    moduleDeviceInflight.clear()
    moduleResolvedCache.clear()
    moduleResolvedInflight.clear()
}

function syncDeviceEntry(connection: Connection): DeviceCacheEntry | null {
    const userId = connection.mediaServer?.userId
    if (!userId) return null
    const entry = moduleDeviceCache.get(`${connection.id}:${userId}`)
    return entry && Date.now() - entry.readAt < DEVICE_CACHE_MS ? entry : null
}

function dropDeviceEntries(connectionId: string): void {
    for (const key of moduleDeviceCache.keys()) {
        if (key.startsWith(`${connectionId}:`)) moduleDeviceCache.delete(key)
    }
}

async function loadDeviceEntry(connection: Connection, encryptionKey: CryptoKey, force: boolean): Promise<DeviceCacheEntry> {
    if (!force) {
        const syncHit = syncDeviceEntry(connection)
        if (syncHit) return syncHit
    }
    // openJellyfinSecret verifies this user ID before any request leaves the client.
    const userId = connection.mediaServer?.userId
    if (!userId) throw new PlayMenuError('sign-in')
    const key = `${connection.id}:${userId}`
    const pending = moduleDeviceInflight.get(key)
    if (pending && !force) return pending
    const generation = playCacheGeneration
    const promise: Promise<DeviceCacheEntry> = openPlaySecret(connection, encryptionKey).then(async secret => {
        if (generation !== playCacheGeneration) throw new DOMException('Session changed', 'AbortError')
        const client = createJellyfinClient(secret.baseUrl, { deviceId: secret.deviceId, timeoutMs: REMOTE_TIMEOUT_MS })
        const read = await client.readRemoteDevices(secret.accessToken, secret.userId)
        const devices = read.devices.map(device => ({
            ...device,
            picture: device.userId ? jellyfinProfileImageUrl(secret.baseUrl, device.userId, device.userPrimaryImageTag, connection.mediaServer?.version) : undefined,
        }))
        const serverOrigin = (() => {
            try { return new URL(secret.baseUrl).origin } catch { return undefined }
        })()
        const entry: DeviceCacheEntry = { devices, silent: read.silentClients, readAt: Date.now(), serverOrigin }
        if (moduleDeviceInflight.get(key) === promise) {
            moduleDeviceCache.delete(key)
            moduleDeviceCache.set(key, entry)
            while (moduleDeviceCache.size > 20) {
                const oldest = moduleDeviceCache.keys().next().value
                if (oldest === undefined) break
                moduleDeviceCache.delete(oldest)
            }
        }
        return entry
    })
    moduleDeviceInflight.set(key, promise)
    const settle = (): void => { if (moduleDeviceInflight.get(key) === promise) moduleDeviceInflight.delete(key) }
    void promise.then(settle, settle)
    return promise
}

async function openPlaySecret(connection: Connection, encryptionKey: CryptoKey) {
    try {
        return await openJellyfinSecret(connection, value => decrypt(value, encryptionKey))
    } catch {
        // Missing, corrupt or mismatched saved credentials all require a fresh sign-in.
        throw new PlayMenuError('sign-in')
    }
}

function loadResolvedItem(key: string, loader: () => Promise<JellyfinRemoteItemMatch | null>): Promise<JellyfinRemoteItemMatch | null> {
    const hit = moduleResolvedCache.get(key)
    if (hit) {
        if (hit.expires > Date.now()) return Promise.resolve(hit.match)
        moduleResolvedCache.delete(key)
    }
    const pending = moduleResolvedInflight.get(key)
    if (pending) return pending
    const generation = playCacheGeneration
    const promise = (async (): Promise<JellyfinRemoteItemMatch | null> => {
        const match = await loader()
        if (match && generation === playCacheGeneration) {
            moduleResolvedCache.delete(key)
            moduleResolvedCache.set(key, { match, expires: Date.now() + RESOLVED_CACHE_MS })
            while (moduleResolvedCache.size > 100) {
                const oldest = moduleResolvedCache.keys().next().value
                if (oldest === undefined) break
                moduleResolvedCache.delete(oldest)
            }
        }
        return match
    })()
    moduleResolvedInflight.set(key, promise)
    const settle = (): void => { if (moduleResolvedInflight.get(key) === promise) moduleResolvedInflight.delete(key) }
    void promise.then(settle, settle)
    return promise
}

const FINE_PRINT: CSSProperties = { fontSize: 9 }
const META_TEXT: CSSProperties = { fontSize: 10 }
const ROW_TITLE: CSSProperties = { fontSize: 13 }

function useIsPhone(): boolean {
    const query = '(max-width: 639px)'
    const [phone, setPhone] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches)
    useEffect(() => {
        const media = window.matchMedia(query)
        const onChange = () => setPhone(media.matches)
        onChange()
        media.addEventListener('change', onChange)
        return () => media.removeEventListener('change', onChange)
    }, [])
    return phone
}

// Brand marks load on demand: the panel keeps its cheap lucide glyph until then.
const LazyDeviceGlyph = lazy(() => import('@/components/activity/device-icons').then(module => ({ default: module.DeviceGlyph })))

function DeviceGlyph({ device }: { device: JellyfinRemoteDevice }) {
    const kind = identifyClient(device).kind
    const Icon = kind === 'tv' ? Tv : kind === 'phone' ? Smartphone : kind === 'tablet' ? Tablet : kind === 'console' ? Gamepad2 : kind === 'browser' ? Globe : Monitor
    return (
        <Suspense fallback={<Icon className="h-4 w-4 shrink-0" />}>
            <LazyDeviceGlyph device={device} badge={false} />
        </Suspense>
    )
}

export function UniversalPlayButton({
    item,
    accounts,
    artworkChrome = null,
    variant = 'hero',
    className,
    style,
    disabled = false,
    ariaHidden,
    buttonRef,
}: UniversalPlayButtonProps) {
    const { isLight } = useTheme()
    const namePrivacy = useUIStore(s => s.isPrivacyModeEnabled ? s.privacyLevelNames : 0)
    const isPhone = useIsPhone()
    const reducedMotion = useReducedMotion()
    const platforms = useMemo(() => collectPlayPlatforms(accounts), [accounts])
    // Server-native ids (Jellyfin GUIDs) cannot open an app: prefer an id the
    // apps understand, keeping a native remote-play id untouched.
    const appItemId = isAppDeepLinkId(item.itemId) ? item.itemId : item.externalId ?? item.itemId
    const appLinkable = isAppDeepLinkId(appItemId)
    const playableType = normalizePlayType(item.type) !== null
    // Open in App is a picker, not a mirror of the configured connections:
    // every linkable title offers all three app targets.
    const showStremio = (platforms.stremio || playableType) && appLinkable
    const nuvioLink = nuvioDetailLink(item.type, appItemId)
    // No tile for a link Nuvio cannot resolve (unknown type or unusable id).
    const showNuvio = appLinkable && nuvioLink !== null
    // Facades serve a landing page at /web, not Jellyfin Web's detail router.
    const servesJellyfinWeb = (connection: Connection) => {
        const product = connection.mediaServer?.product
        return product === 'jellyfin' || product === 'compatible'
    }
    const showJellyfinWeb = platforms.jellyfin.some(({ connection }) => servesJellyfinWeb(connection))
    const showAppsSection = showStremio || showNuvio || showJellyfinWeb
    // A picker with nothing in it is a dead end: require a real target and a playable type.
    const visible = playableType && (showStremio || showNuvio || platforms.jellyfin.length > 0)

    const [open, setOpen] = useState(false)
    const [remembered, setRemembered] = useState<RememberedPlayTarget | null>(() => loadRememberedTarget())
    const [mode, setMode] = useState<'play' | 'open'>('play')
    const [deviceState, setDeviceState] = useState<Record<string, ConnectionDevices>>({})
    const [pending, setPending] = useState<string | null>(null)
    // `label` is the full contextual text for accessible names/live regions;
    // `badge` is the compact visible pill ('Playing' / 'Sent').
    const [sent, setSent] = useState<{ key: string; action: JellyfinRemoteAction; label: string; badge: 'Playing' | 'Sent' } | null>(null)
    // `kind: 'unconfirmed'` is the amber Play-timeout notice only; every real
    // failure stays `kind` undefined and renders as a destructive error.
    const [rowError, setRowError] = useState<{ key?: string; message: string; kind?: 'unconfirmed' } | null>(null)
    const [panel, setPanel] = useState<PanelPosition | null>(null)
    const [showOfflineServers, setShowOfflineServers] = useState(false)

    const rootRef = useRef<HTMLDivElement>(null)
    const panelRef = useRef<HTMLDivElement>(null)
    const pendingRef = useRef(false)
    // Monotonic generation for the send lock: closing bumps it so a late
    // finally from an aborted send cannot re-lock or unlock the next panel.
    const sendGenRef = useRef(0)
    // Mirror of mode for async send completions: a result landing after the
    // user switched Play/Open must not surface as feedback for the new mode.
    const modeRef = useRef<JellyfinRemoteAction>('play')
    const refreshControllers = useRef<Map<string, AbortController>>(new Map())
    const sendControllers = useRef<Map<string, AbortController>>(new Map())
    const webController = useRef<AbortController | null>(null)
    const sentTimer = useRef<number | null>(null)
    const prewarmTimer = useRef<number | null>(null)
    const wasOpen = useRef(false)
    const focusPending = useRef(false)
    const instanceId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
    const panelId = `universal-play-panel-${instanceId}`

    const attachPanel = useCallback((node: HTMLDivElement | null) => {
        panelRef.current = node
        if (node !== null && focusPending.current) {
            focusPending.current = false
            node.focus()
        }
    }, [])

    const stopRefresh = useCallback(() => {
        for (const controller of refreshControllers.current.values()) controller.abort()
        refreshControllers.current.clear()
    }, [])

    const cancelSentTimer = useCallback(() => {
        if (sentTimer.current === null) return
        window.clearTimeout(sentTimer.current)
        sentTimer.current = null
    }, [])

    const abortWork = useCallback(() => {
        for (const controller of sendControllers.current.values()) controller.abort()
        sendControllers.current.clear()
        webController.current?.abort()
        webController.current = null
    }, [])

    const close = useCallback(() => {
        // A reopened panel must accept clicks immediately, not wait for the
        // aborted send's finally: bump the generation and release the lock.
        sendGenRef.current++
        pendingRef.current = false
        cancelSentTimer()
        abortWork()
        setSent(null)
        setPending(null)
        setOpen(false)
        setRowError(null)
    }, [cancelSentTimer, abortWork])

    // The mobile sheet registers itself as a dialog escape layer (MobileSheet's
    // registerEscapeLayer), making any parent Dialog non-topmost while Play is open.

    // Switching Play/Open drops the previous action's feedback outright:
    // a success or error for one action must never read as the other's.
    const changeMode = useCallback((next: JellyfinRemoteAction) => {
        if (modeRef.current === next) return
        modeRef.current = next
        cancelSentTimer()
        setSent(null)
        setRowError(null)
        setMode(next)
    }, [cancelSentTimer])

    useEffect(() => subscribeRememberedTarget(target => setRemembered(target)), [])

    useEffect(() => {
        const onOtherPanel = (event: Event) => {
            const detail = (event as CustomEvent<string>).detail
            if (detail === instanceId) return
            close()
        }
        window.addEventListener(PANEL_OPEN_EVENT, onOtherPanel)
        return () => window.removeEventListener(PANEL_OPEN_EVENT, onOtherPanel)
    }, [instanceId, close])

    // A new title must never inherit the previous menu, command or feedback.
    useEffect(() => {
        sendGenRef.current++
        pendingRef.current = false
        if (prewarmTimer.current !== null) {
            window.clearTimeout(prewarmTimer.current)
            prewarmTimer.current = null
        }
        cancelSentTimer()
        abortWork()
        setOpen(false)
        modeRef.current = 'play'
        setMode('play')
        setPending(null)
        setSent(null)
        setRowError(null)
        setDeviceState({})
        setShowOfflineServers(false)
    }, [item.itemId, item.season, item.episode, cancelSentTimer, abortWork])

    // Focus returns to the Play pill on close (including auto-close); opening focuses the panel itself.
    useEffect(() => {
        if (open) {
            wasOpen.current = true
            return
        }
        if (wasOpen.current) {
            wasOpen.current = false
            rootRef.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')?.focus()
        }
    }, [open])

    const refreshDevices = useCallback(async (force = false, connectionId?: string) => {
        const generation = playCacheGeneration
        const encryptionKey = useAuthStore.getState().encryptionKey
        const targets = connectionId === undefined ? platforms.jellyfin : platforms.jellyfin.filter(target => target.connection.id === connectionId)
        if (targets.length === 0) return
        for (const target of targets) refreshControllers.current.get(target.connection.id)?.abort()
        await Promise.all(targets.map(async ({ connection }) => {
            if (!force) {
                const hit = syncDeviceEntry(connection)
                if (hit) {
                    setDeviceState(previous => ({
                        ...previous,
                        [connection.id]: { status: 'ready', devices: hit.devices, silent: hit.silent, serverOrigin: hit.serverOrigin },
                    }))
                    return
                }
            }
            const controller = new AbortController()
            refreshControllers.current.set(connection.id, controller)
            setDeviceState(previous => ({
                ...previous,
                [connection.id]: {
                    status: 'loading',
                    devices: previous[connection.id]?.devices ?? [],
                    silent: previous[connection.id]?.silent ?? 0,
                    serverOrigin: previous[connection.id]?.serverOrigin,
                },
            }))
            try {
                if (!encryptionKey) throw new PlayMenuError('locked')
                const entry = await loadDeviceEntry(connection, encryptionKey, force)
                if (controller.signal.aborted || generation !== playCacheGeneration) return
                setDeviceState(previous => ({
                    ...previous,
                    [connection.id]: { status: 'ready', devices: entry.devices, silent: entry.silent, serverOrigin: entry.serverOrigin },
                }))
            } catch (error) {
                if (controller.signal.aborted || generation !== playCacheGeneration) return
                dropDeviceEntries(connection.id)
                setDeviceState(previous => ({
                    ...previous,
                    [connection.id]: {
                        status: 'error',
                        devices: [],
                        silent: 0,
                        error: describePlayError(error, 'devices'),
                    },
                }))
            } finally {
                if (refreshControllers.current.get(connection.id) === controller) refreshControllers.current.delete(connection.id)
            }
        }))
    }, [platforms.jellyfin])

    useEffect(() => {
        if (!open) {
            stopRefresh()
            return
        }
        void refreshDevices()
    }, [open, refreshDevices, stopRefresh])

    // An open Play panel keeps its connections on the fast poll tier so a device
    // that just started playing appears within seconds.
    useEffect(() => {
        if (!open) return undefined
        const releases = platforms.jellyfin.map(({ connection }) => acquireSessionPanel(connection.id))
        return () => { for (const release of releases) release() }
    }, [open, platforms.jellyfin])

    useEffect(() => () => {
        stopRefresh()
        abortWork()
        cancelSentTimer()
        if (prewarmTimer.current !== null) window.clearTimeout(prewarmTimer.current)
    }, [stopRefresh, abortWork, cancelSentTimer])

    const updatePanel = useCallback(() => {
        const element = rootRef.current
        if (!element) return
        const rect = element.getBoundingClientRect()
        const width = Math.min(PANEL_WIDTH, window.innerWidth - 16)
        const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8))
        const below = window.innerHeight - rect.bottom - PANEL_GAP - 8
        const above = rect.top - PANEL_GAP - 8
        // Always open below the pill unless that space is cramped and above is clearly larger.
        const placeAbove = below < 220 && above > below + 120
        const originX = Math.min(Math.max(rect.left - left + 20, 12), width - 12)
        if (placeAbove) {
            setPanel({
                left,
                bottom: window.innerHeight - rect.top + PANEL_GAP,
                width,
                originX,
                above: true,
                maxHeight: Math.max(PANEL_MIN_HEIGHT, Math.min(PANEL_MAX_HEIGHT, above)),
            })
            return
        }
        const top = rect.bottom + PANEL_GAP
        setPanel({
            left,
            top,
            width,
            originX,
            above: false,
            maxHeight: Math.max(PANEL_MIN_HEIGHT, Math.min(PANEL_MAX_HEIGHT, window.innerHeight - top - 16)),
        })
    }, [])

    useEffect(() => {
        if (!open || isPhone) { setPanel(null); return }
        updatePanel()
        window.addEventListener('resize', updatePanel)
        window.addEventListener('scroll', updatePanel, true)
        return () => {
            window.removeEventListener('resize', updatePanel)
            window.removeEventListener('scroll', updatePanel, true)
        }
    }, [open, isPhone, updatePanel])

    useEffect(() => {
        if (!open) return
        const onPointerDown = (event: PointerEvent) => {
            const target = event.target as Node
            if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) return
            close()
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            close()
        }
        // Capture phase: DialogContent stops propagation on its own pointerdown.
        document.addEventListener('pointerdown', onPointerDown, true)
        window.addEventListener('keydown', onKeyDown, true)
        return () => {
            document.removeEventListener('pointerdown', onPointerDown, true)
            window.removeEventListener('keydown', onKeyDown, true)
        }
    }, [open, close])

    const openMenu = () => {
        window.dispatchEvent(new CustomEvent(PANEL_OPEN_EVENT, { detail: instanceId }))
        cancelSentTimer()
        focusPending.current = true
        setSent(null)
        setRowError(null)
        // Never stick on "Open details" from a previous target.
        modeRef.current = 'play'
        setMode('play')
        setShowOfflineServers(false)
        // Seed from the module cache so the panel paints with devices at 0 ms.
        const seed: Record<string, ConnectionDevices> = {}
        for (const { connection } of platforms.jellyfin) {
            const hit = syncDeviceEntry(connection)
            if (hit) seed[connection.id] = { status: 'ready', devices: hit.devices, silent: hit.silent, serverOrigin: hit.serverOrigin }
        }
        if (Object.keys(seed).length > 0) setDeviceState(previous => ({ ...previous, ...seed }))
        setOpen(true)
    }

    const toggleOpen = () => {
        if (open) close()
        else openMenu()
    }

    const remember = (target: RememberedPlayTarget) => {
        saveRememberedTarget(target)
        setRemembered(target)
    }

    const connectionLabel = (connection: Connection) =>
        connection.mediaServer?.productName || connection.displayName || 'Jellyfin'

    type PlayTarget = { accountId: string; connection: Connection }
    const profileName = (target: PlayTarget) => {
        const account = accounts.find(entry => entry.id === target.accountId)
        return maskNameLevel(account?.name?.trim() || target.connection.mediaServer?.userName?.trim() || 'Me', namePrivacy)
    }

    const isConnectionProfile = (target: PlayTarget, device: PlayDevice) => {
        const deviceUserId = device.userId?.trim() ?? ''
        const connectionUserId = target.connection.mediaServer?.userId?.trim() ?? ''
        return deviceUserId !== '' && connectionUserId !== '' && normalizeGuid(deviceUserId) === normalizeGuid(connectionUserId)
    }

    const accountServerLabel = (target: PlayTarget, device?: PlayDevice) =>
        formatPlayTargetLabel({
            accountName: profileName(target),
            serverName: connectionLabel(target.connection),
            isOwnProfile: device !== undefined && isConnectionProfile(target, device),
            deviceUserName: device?.userName ? maskNameLevel(device.userName, namePrivacy) : undefined,
            hasDevice: device !== undefined,
        })

    const parsed = parsePlayItemId(item.itemId)
    const remoteType = item.type.trim().toLowerCase() === 'tv' ? 'series' : item.type.trim().toLowerCase()
    const effectiveType = effectivePlayType(remoteType, item.episode ?? parsed.episode)

    const providerItem = (extra?: { imdbId?: string; tmdbId?: number; tvdbId?: string; name?: string }) => {
        // Activity ids can look like `tt1234567:1:14`, `tmdb:1234:1:14` or `tvdb:1234:1:14`; the suffix carries the episode.
        const parsedTmdb = parsed.tmdbId !== undefined && /^\d+$/.test(parsed.tmdbId) ? Number(parsed.tmdbId) : undefined
        return {
            type: effectiveType,
            imdbId: extra?.imdbId ?? parsed.imdbId,
            tmdbId: item.tmdbId ?? extra?.tmdbId ?? parsedTmdb,
            tvdbId: extra?.tvdbId ?? parsed.tvdbId,
            name: extra?.name ?? item.name,
            season: item.season ?? parsed.season,
            episode: item.episode ?? parsed.episode,
        }
    }

    /** Native id carried by the activity id itself, for the connection it came from. */
    const sourceNativeId = (): string | null => sourceNativeItemId(item.itemId, item.sourceConnectionId)

    /** Native Jellyfin id already recorded for this connection, if any. */
    const nativeItemId = (connectionId: string): string | null =>
        item.mediaTargets?.find(target => target.connectionId === connectionId)?.itemId ?? null

    type PlaySecret = Awaited<ReturnType<typeof openJellyfinSecret>>
    type PlayClient = ReturnType<typeof createJellyfinClient>

    /** Provider ids of the cross-account source item, read from its own server when the activity id lacks them. */
    const sourceProviderIds = async (encryptionKey: CryptoKey) => {
        const sourceId = item.sourceConnectionId
        const native = sourceNativeId()
        if (!sourceId || native === null) return null
        const source = platforms.jellyfin.find(entry => entry.connection.id === sourceId)
        if (!source) return null
        const secret = await openPlaySecret(source.connection, encryptionKey)
        const client = createJellyfinClient(secret.baseUrl, { deviceId: secret.deviceId, timeoutMs: REMOTE_TIMEOUT_MS })
        return client.readItemProviderIds(secret.accessToken, secret.userId, native)
    }

    const sourceIdsCache = useRef(new Map<string, Promise<JellyfinRemotePlayItem & { name?: string } | null>>())
    const sourceProviderIdsOnce = (encryptionKey: CryptoKey) => {
        const sourceId = item.sourceConnectionId
        const native = sourceNativeId()
        if (!sourceId || native === null) return Promise.resolve(null)
        const key = `${playCacheGeneration}:${sourceId}:${native}`
        const hit = sourceIdsCache.current.get(key)
        if (hit) return hit
        const promise = sourceProviderIds(encryptionKey).catch(() => null)
        sourceIdsCache.current.set(key, promise)
        return promise
    }

    const resolveForConnection = async (connection: Connection, secret: PlaySecret, client: PlayClient, encryptionKey?: CryptoKey, signal?: AbortSignal): Promise<JellyfinRemoteItemMatch | null> => {
        const native = nativeItemId(connection.id)
        if (native !== null) {
            // A stored media target can outlive a library change: confirm the id
            // still exists before skipping provider resolution.
            try {
                const found = await client.readItem(secret.accessToken, secret.userId, native, signal)
                return { itemId: native, itemType: found.Type ?? remoteItemType(effectiveType), itemName: found.Name ?? item.name }
            } catch (error) {
                if (!(error instanceof JellyfinError && error.kind === 'unsupported')) throw error
            }
        }
        if (item.sourceConnectionId === connection.id) {
            const own = sourceNativeId()
            if (own !== null) return { itemId: own, itemType: remoteItemType(effectiveType), itemName: item.name }
        }
        let provider = providerItem()
        if (remoteProviderValues(provider).length === 0 && encryptionKey !== undefined) {
            // TVDB-only and scoped native ids carry no provider id: read them from the source item once.
            const source = await sourceProviderIdsOnce(encryptionKey)
            if (source !== null) provider = providerItem(source)
        }
        if (remoteProviderValues(provider).length === 0) throw new PlayMenuError('title-unresolved')
        const key = [connection.id, secret.userId, provider.type, provider.imdbId ?? '', provider.tmdbId ?? '', provider.tvdbId ?? '', provider.season ?? '', provider.episode ?? ''].join(':')
        return loadResolvedItem(key, () => client.resolveItemIdByProvider(secret.accessToken, secret.userId, provider, signal, connection.mediaServer?.product))
    }

    // Debounced hover/focus pre-warm: devices and the resolved item are ready before the tap lands.
    const schedulePrewarm = () => {
        if (prewarmTimer.current !== null || disabled) return
        const generation = playCacheGeneration
        prewarmTimer.current = window.setTimeout(() => {
            prewarmTimer.current = null
            if (generation !== playCacheGeneration || navigator.onLine === false) return
            const navConnection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection
            if (navConnection?.saveData) return
            if (navConnection?.effectiveType && /(^|-)2g$/.test(navConnection.effectiveType)) return
            const encryptionKey = useAuthStore.getState().encryptionKey
            if (!encryptionKey) return
            for (const { connection } of platforms.jellyfin) {
                void loadDeviceEntry(connection, encryptionKey, false).catch(() => {})
                if (nativeItemId(connection.id) !== null) continue
                if (item.sourceConnectionId === connection.id && sourceNativeId() !== null) continue
                void (async () => {
                    const secret = await openPlaySecret(connection, encryptionKey)
                    if (generation !== playCacheGeneration) return
                    const client = createJellyfinClient(secret.baseUrl, { deviceId: secret.deviceId, timeoutMs: REMOTE_TIMEOUT_MS })
                    await resolveForConnection(connection, secret, client, encryptionKey)
                })().catch(() => {})
            }
        }, PREWARM_DEBOUNCE_MS)
    }

    const sendTo = async (connection: Connection, device: JellyfinRemoteDevice, sendMode: JellyfinRemoteAction = mode) => {
        const key = remoteFeedbackKey(sendMode, connection.id, device.sessionId)
        // Defense in depth behind the row's aria-disabled state: an unsupported
        // action is never sent, whatever the click path.
        if (!remoteActionAttemptable(device, sendMode)) {
            setRowError({ key, message: remoteActionExplanation(device, sendMode) })
            return
        }
        // pending state only updates after a re-render; the ref blocks a second click in the same tick.
        if (pendingRef.current) return
        pendingRef.current = true
        const gen = sendGenRef.current
        setRowError(null)
        setPending(key)
        const controller = new AbortController()
        sendControllers.current.set(key, controller)
        const generation = playCacheGeneration
        try {
            const encryptionKey = useAuthStore.getState().encryptionKey
            if (!encryptionKey) throw new PlayMenuError('locked')
            const secret = await openPlaySecret(connection, encryptionKey)
            if (controller.signal.aborted || generation !== playCacheGeneration) return
            const client = createJellyfinClient(secret.baseUrl, { deviceId: secret.deviceId })
            const target: JellyfinRemoteItemMatch | null = await resolveForConnection(connection, secret, client, encryptionKey, controller.signal)
            if (controller.signal.aborted || generation !== playCacheGeneration) return
            if (target === null) throw new PlayMenuError('title-unavailable')
            await client.sendRemoteCommand(secret.accessToken, {
                sessionId: device.sessionId,
                itemId: target.itemId,
                itemType: target.itemType,
                itemName: target.itemName || item.name || 'Item',
                mode: sendMode,
                ...(sendMode === 'play' && typeof item.startPositionTicks === 'number' && item.startPositionTicks > 0
                    ? { startPositionTicks: item.startPositionTicks }
                    : {}),
            }, controller.signal)
            if (controller.signal.aborted || generation !== playCacheGeneration) return
            // A 204 from the POST only means the server accepted it. Confirm the
            // session actually started the item before promising success.
            let started = true
            if (sendMode === 'play') {
                started = await waitForRemoteStart(
                    pollSignal => client.readSessionNowPlaying(secret.accessToken, secret.userId, device.sessionId, pollSignal),
                    { itemId: target.itemId, itemType: target.itemType },
                    controller.signal,
                ).catch(error => {
                    if (controller.signal.aborted) throw error
                    return false
                })
            }
            if (controller.signal.aborted || generation !== playCacheGeneration) return
            if (!started) {
                // Unconfirmed includes a failed/timed-out poll: neutral amber
                // copy (the command was accepted), never a red failure, and
                // nothing shown under a different mode.
                if (modeRef.current === sendMode) {
                    setRowError({ key, kind: 'unconfirmed', message: "Sent, but playback isn't confirmed yet." })
                }
                return
            }
            remember({ kind: 'jellyfin', connectionId: connection.id, deviceId: device.deviceId, ...(device.userId ? { userId: device.userId } : {}), deviceName: device.deviceName, client: device.client, mode: sendMode })
            if (modeRef.current !== sendMode) return
            // Play is confirmed by NowPlaying above; Open has no confirmation
            // poll, so its label says only that the command was sent.
            setSent({
                key,
                action: sendMode,
                badge: sendMode === 'open' ? 'Sent' : 'Playing',
                label: sendMode === 'open' ? `Open sent to ${device.deviceName}` : `Playing on ${device.deviceName}`,
            })
            cancelSentTimer()
            sentTimer.current = window.setTimeout(() => {
                sentTimer.current = null
                setSent(null)
                setOpen(false)
            }, SENT_HOLD_MS)
        } catch (error) {
            if (!controller.signal.aborted && generation === playCacheGeneration && modeRef.current === sendMode) {
                setRowError({ key, message: describePlayError(error, 'send') })
                if (error instanceof JellyfinError && error.status === 404) void refreshDevices(true, connection.id)
            }
        } finally {
            if (sendControllers.current.get(key) === controller) sendControllers.current.delete(key)
            // A send from a closed panel must not unlock (or relock) the next one.
            if (sendGenRef.current === gen) {
                pendingRef.current = false
                if (!controller.signal.aborted) setPending(current => current === key ? null : current)
            }
        }
    }

    const openWeb = async (connection: Connection) => {
        const key = `web:${connection.id}`
        if (pendingRef.current) return
        // iOS only honors window.open inside the tap gesture: open the tab now,
        // then navigate it once decryption and item resolution finish.
        const tab = window.open('', '_blank')
        if (tab === null || tab.closed) {
            setRowError({ message: describePlayError(new PlayMenuError('popup-blocked'), 'web') })
            return
        }
        tab.opener = null
        pendingRef.current = true
        const gen = sendGenRef.current
        setRowError(null)
        setPending(key)
        webController.current?.abort()
        const controller = new AbortController()
        webController.current = controller
        const generation = playCacheGeneration
        let navigated = false
        try {
            const encryptionKey = useAuthStore.getState().encryptionKey
            if (!encryptionKey) throw new PlayMenuError('locked')
            const secret = await openPlaySecret(connection, encryptionKey)
            if (controller.signal.aborted || generation !== playCacheGeneration) return
            const client = createJellyfinClient(secret.baseUrl, { deviceId: secret.deviceId })
            const match = await resolveForConnection(connection, secret, client, encryptionKey, controller.signal)
            const itemId: string | null = match?.itemId ?? null
            if (controller.signal.aborted || generation !== playCacheGeneration) return
            if (itemId === null) throw new PlayMenuError('title-unavailable')
            navigated = openJellyfinWebDetail(secret.baseUrl, itemId, tab)
            if (!navigated) throw new PlayMenuError('popup-blocked')
            close()
        } catch (error) {
            if (controller.signal.aborted || generation !== playCacheGeneration) return
            setRowError({ message: describePlayError(error, 'web') })
        } finally {
            // A tab opened for a request that never navigated (error or abort) must not linger blank.
            if (!navigated && !tab.closed) tab.close()
            if (webController.current === controller) webController.current = null
            if (sendGenRef.current === gen) {
                pendingRef.current = false
                if (!controller.signal.aborted) setPending(current => current === key ? null : current)
            }
        }
    }

    if (!visible) return null

    const heroTone = 'surface-lit text-primary-foreground hover:brightness-95'
    const iconClass = variant === 'hero' ? 'h-4 w-4' : 'h-3.5 w-3.5'
    // 100% the original Apple TV Play pill: one continuous surface, no split.
    // The pill stays theme primary in both variants; artwork chrome only
    // tints the popover glass panel below, never the Play button itself.
    const pillBase = variant === 'hero'
        ? 'inline-flex h-11 flex-1 items-center justify-center gap-2.5 rounded-full px-7 text-sm font-bold shadow-xl transition-[transform,background-color,color,filter] duration-300 motion-reduce:transition-none active:scale-95 focus-visible:outline-none focus-visible:ring-2 sm:w-auto sm:flex-none sm:justify-start'
        : 'relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-4 text-xs font-bold shadow-md transition-[transform,background-color,color,filter] duration-300 motion-reduce:transition-none active:scale-95 focus-visible:outline-none focus-visible:ring-2 sm:h-9 sm:px-5'

    const tint = artworkChrome?.dominant
    const glassBase = isLight ? '255 255 255' : '9 9 11'
    const glassStyle: CSSProperties | undefined = tint
        ? {
            background: `linear-gradient(180deg, rgb(${tint.r} ${tint.g} ${tint.b} / ${isLight ? 0.16 : 0.24}) 0%, rgb(${glassBase} / ${isLight ? 0.94 : 0.93}) 44%, rgb(${glassBase} / ${isLight ? 0.98 : 0.97}) 100%)`,
            boxShadow: isLight
                ? `inset 0 1px 0 rgb(255 255 255 / 0.6), 0 30px 80px -24px rgb(${tint.r} ${tint.g} ${tint.b} / 0.35)`
                : `inset 0 1px 0 rgb(255 255 255 / 0.10), 0 30px 80px -24px rgb(${tint.r} ${tint.g} ${tint.b} / 0.55)`,
        }
        : undefined

    const anyLoading = Object.values(deviceState).some(entry => entry.status === 'loading')

    const profilePicture = (target: PlayTarget, device?: PlayDevice) => {
        const identity = target.connection.mediaServer
        const sameProfile = !device || isConnectionProfile(target, device)
        const account = sameProfile ? accounts.find(entry => entry.id === target.accountId) : undefined
        const name = device?.userName || account?.name || (sameProfile && identity?.userName) || 'Jellyfin'
        return <JellyfinProfilePicture name={name} src={device?.picture} account={account} className="h-5 w-5" />
    }
    type DevicePair = {
        target: PlayTarget
        device: PlayDevice
        lastUsed: boolean
        isOwnProfile: boolean
        serverId?: string
        serverOrigin?: string
        serverKey: string
    }

    const deviceStatus = (device: JellyfinRemoteDevice): string =>
        device.isPaused ? 'Paused' : device.isPlaying ? 'Playing now' : 'Online'

    // One eligibility read for both row shapes: capability, attemptability
    // and the explanation all come from remote-play's single source.
    const deviceActionState = (device: JellyfinRemoteDevice) => {
        const capability = remoteActionCapability(device, mode)
        return {
            capability,
            able: capability !== 'unsupported',
            unverified: capability === 'unknown',
            explanation: remoteActionExplanation(device, mode),
        }
    }

    const deviceRow = ({ target, device, lastUsed }: DevicePair) => {
        const connection = target.connection
        const key = remoteFeedbackKey(mode, connection.id, device.sessionId)
        const { capability, able, explanation } = deviceActionState(device)
        const isSending = pending === key
        const isSent = sent?.key === key
        const error = rowError?.key === key ? rowError.message : null
        const errorUnconfirmed = error !== null && rowError?.kind === 'unconfirmed'
        const reasonId = `${instanceId}-reason-${key.replace(/[^a-zA-Z0-9_-]/g, '-')}`
        const label = accountServerLabel(target, device)
        const clientLine = device.client === device.deviceName
            ? deviceStatus(device)
            : `${device.client} · ${deviceStatus(device)}`
        return (
            <button
                key={key}
                type="button"
                disabled={pending !== null}
                aria-disabled={!able || undefined}
                aria-describedby={capability === 'supported' ? undefined : reasonId}
                aria-label={`${mode === 'play' ? 'Play' : 'Open details'} on ${device.deviceName}, ${clientLine}, via ${label}${capability === 'supported' ? '' : `, ${explanation}`}${isSent && sent ? `, ${sent.label}` : ''}`}
                onClick={() => { if (able) void sendTo(connection, device, mode) }}
                className={cn(
                    'group flex min-h-11 w-full items-center gap-3 rounded-2xl px-2.5 py-2 text-left transition-colors',
                    able ? 'hover:bg-muted' : 'cursor-not-allowed',
                    isSent && 'bg-success/10',
                )}
            >
                <span className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground">
                    <DeviceGlyph device={device} />
                    <span
                        className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full"
                        style={{
                            background: device.online ? 'hsl(var(--success))' : 'hsl(var(--muted-foreground) / 0.45)',
                            boxShadow: '0 0 0 2px hsl(var(--popover))',
                        }}
                    />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                    <span className="flex items-center gap-1.5 truncate font-semibold text-foreground" style={ROW_TITLE}>
                        <span className="truncate">{device.deviceName}</span>
                        {lastUsed && (
                            <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 font-semibold tracking-wide text-muted-foreground" style={FINE_PRINT}>Last used</span>
                        )}
                    </span>
                    <span className="truncate text-muted-foreground" style={META_TEXT}>{clientLine}</span>
                    <span className="mt-0.5 inline-flex max-w-full items-center gap-1.5 self-start font-semibold text-muted-foreground" style={FINE_PRINT}>
                        {profilePicture(target, device)}<span className="truncate">{label}</span>
                    </span>
                    {error && (
                        <span
                            data-feedback={errorUnconfirmed ? 'unconfirmed' : 'error'}
                            className={cn('mt-0.5 leading-snug', errorUnconfirmed ? 'font-semibold text-warning' : 'text-destructive')}
                            style={META_TEXT}
                            aria-live="polite"
                        >{error}</span>
                    )}
                    {capability !== 'supported' && !error && (
                        <span id={reasonId} className="mt-0.5 leading-snug text-muted-foreground" style={META_TEXT}>
                            {explanation}
                        </span>
                    )}
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                    {isSent && sent
                        ? <span data-feedback="sent" aria-label={sent.label} className="shrink-0 rounded-full bg-success px-2 py-0.5 font-bold text-success-foreground" style={META_TEXT} aria-live="polite">{sent.badge}</span>
                        : isSending
                            ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                            : able
                                ? <Play className="h-4 w-4 fill-current text-foreground" />
                                : null}
                </span>
            </button>
        )
    }

    const heroCard = ({ target, device, lastUsed }: DevicePair) => {
        const connection = target.connection
        const key = remoteFeedbackKey(mode, connection.id, device.sessionId)
        const { capability, able, explanation } = deviceActionState(device)
        const isSending = pending === key
        const isSent = sent?.key === key
        const error = rowError?.key === key ? rowError.message : null
        const errorUnconfirmed = error !== null && rowError?.kind === 'unconfirmed'
        const reasonId = `${instanceId}-hero-reason-${key.replace(/[^a-zA-Z0-9_-]/g, '-')}`
        const label = accountServerLabel(target, device)
        const status = deviceStatus(device)
        const clientLine = device.client === device.deviceName ? status : `${device.client} · ${status}`
        return (
            <button
                key={`hero:${key}`}
                type="button"
                disabled={pending !== null}
                aria-disabled={!able || undefined}
                aria-describedby={capability === 'supported' ? undefined : reasonId}
                aria-label={`${mode === 'play' ? 'Play' : 'Open details'} on ${device.deviceName}${lastUsed ? ', last used target' : ''}, ${clientLine}, via ${label}${capability === 'supported' ? '' : `, ${explanation}`}${isSent && sent ? `, ${sent.label}` : ''}`}
                onClick={() => { if (able) void sendTo(connection, device, mode) }}
                className={cn(
                    'mx-1.5 mb-1 flex min-h-11 w-[calc(100%-12px)] items-center gap-3 rounded-2xl border border-border bg-card px-3 py-3 text-left text-card-foreground transition-colors',
                    able ? 'hover:bg-muted' : 'cursor-not-allowed',
                    isSent && 'bg-success/10',
                )}
            >
                <span className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground">
                    <DeviceGlyph device={device} />
                    {device.online && (
                        <span
                            className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-success"
                            style={{ boxShadow: '0 0 0 2px hsl(var(--popover))' }}
                        />
                    )}
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                    {lastUsed && (
                        <span className="self-start rounded-full bg-muted px-1.5 py-0.5 font-bold uppercase tracking-wide text-muted-foreground" style={FINE_PRINT}>Last used target</span>
                    )}
                    <span className="truncate text-[15px] font-extrabold leading-snug text-foreground">{device.deviceName}</span>
                    <span className="truncate text-muted-foreground" style={META_TEXT}>{clientLine}</span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-muted-foreground" style={META_TEXT}>
                        {profilePicture(target, device)}<span className="truncate">{label}</span>
                    </span>
                    {error && (
                        <span
                            data-feedback={errorUnconfirmed ? 'unconfirmed' : 'error'}
                            className={cn('mt-0.5 leading-snug', errorUnconfirmed ? 'font-semibold text-warning' : 'text-destructive')}
                            style={META_TEXT}
                            aria-live="polite"
                        >{error}</span>
                    )}
                    {capability !== 'supported' && !error && (
                        <span id={reasonId} className="mt-0.5 leading-snug text-muted-foreground" style={META_TEXT}>{explanation}</span>
                    )}
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                    {isSent && sent
                        ? <span data-feedback="sent" aria-label={sent.label} className="shrink-0 rounded-full bg-success px-2 py-1 font-bold text-success-foreground" style={META_TEXT} aria-live="polite">{sent.badge}</span>
                        : isSending
                            ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                            : able
                                ? (
                                    <span className="inline-flex items-center gap-1 rounded-full bg-primary px-3 py-1.5 font-bold text-primary-foreground" style={META_TEXT}>
                                        <Play className="h-3 w-3 fill-current" />
                                        {mode === 'open' ? 'Open details' : 'Play'}
                                    </span>
                                )
                                : null}
                </span>
            </button>
        )
    }

    const dockCell = (options: { key: string; label: string; badge: string; logo?: string; profile?: PlayTarget; lastUsed?: boolean; ariaLabel: string; disabled?: boolean; onClick: () => void }) => (
        <button
            key={options.key}
            type="button"
            disabled={options.disabled === true}
            aria-label={options.ariaLabel}
            onClick={options.onClick}
            className="flex min-h-11 min-w-0 flex-col items-center gap-1.5 rounded-2xl border border-border bg-background px-1.5 py-2.5 text-center text-foreground transition-colors hover:bg-muted disabled:opacity-50"
        >
            <span className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-white ring-1 ring-black/10">
                {options.logo
                    ? <img src={options.logo} alt="" className="h-7 w-7 object-contain" />
                    : <Globe className="h-4 w-4 text-neutral-800" />}
            </span>
            <span className="max-w-full truncate text-[11px] font-bold leading-tight">{options.label}</span>
            <span className="flex max-w-full items-center gap-1 text-muted-foreground" style={FINE_PRINT}>
                {options.profile && profilePicture(options.profile)}
                <span className="truncate font-mono">{options.badge}</span>
            </span>
            {options.lastUsed && (
                <span className="inline-flex items-center gap-1 font-semibold text-muted-foreground" style={FINE_PRINT}>
                    <span className="h-1.5 w-1.5 rounded-full bg-success" />
                    Last used
                </span>
            )}
        </button>
    )

    const stremioLogo = getPlatformEntry('stremio')?.logo
    const nuvioLogo = getPlatformEntry('nuvio')?.logo
    const jellyfinLogo = getPlatformEntry('jellyfin')?.logo

    const onModeKeyDown = (event: ReactKeyboardEvent) => {
        const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']
        if (!keys.includes(event.key)) return
        event.preventDefault()
        const next = event.key === 'Home' ? 'play' : event.key === 'End' ? 'open' : mode === 'play' ? 'open' : 'play'
        changeMode(next)
        requestAnimationFrame(() => panelRef.current?.querySelector<HTMLElement>(`[data-mode="${next}"]`)?.focus())
    }

    const scopedRememberedFor = (connection: Connection): Extract<RememberedPlayTarget, { kind: 'jellyfin' }> | undefined => {
        if (remembered?.kind !== 'jellyfin' || remembered.connectionId !== connection.id) return undefined
        const explicitUserId = remembered.userId?.trim()
        if (explicitUserId) return remembered
        // Legacy remembered entries carry no userId: scope them to this connection's
        // own profile so neither sorting nor badging promotes another profile's device.
        const ownUserId = connection.mediaServer?.userId?.trim()
        return ownUserId ? { ...remembered, userId: ownUserId } : undefined
    }

    // O3 across every server: one hero, compact extras, empty servers collapsed.
    type ServerView = { target: PlayTarget; state: ConnectionDevices | undefined; devices: PlayDevice[]; onlineDevices: PlayDevice[] }
    const serverViews: ServerView[] = platforms.jellyfin.map(target => {
        const state = deviceState[target.connection.id]
        // Only a fresh, successful read may offer devices: a stale list kept
        // across an error must never stay online or clickable.
        const ready = state?.status === 'ready'
        const rawDevices = ready ? state.devices : []
        const rememberedHere = scopedRememberedFor(target.connection)
        const devices = sortRemoteDevices(rawDevices, rememberedHere)
        return { target, state, devices, onlineDevices: ready ? devices.filter(device => device.online) : [] }
    })
    // The same physical player can answer under several household connections:
    // collapse those rows so it is offered once, preferring the best view.
    const flatOnline: DevicePair[] = dedupeRemoteDevicePairs(serverViews.flatMap(view => {
        const rememberedHere = scopedRememberedFor(view.target.connection)
        const rememberedDevice = rememberedHere === undefined ? null : findRememberedDevice(rememberedHere, view.devices)
        return view.onlineDevices.map(device => {
            const isOwnProfile = isConnectionProfile(view.target, device)
            return {
                target: view.target,
                device,
                lastUsed: rememberedDevice?.sessionId === device.sessionId,
                isOwnProfile,
                serverId: view.target.connection.mediaServer?.serverId,
                serverOrigin: view.state?.serverOrigin,
                serverKey: view.target.connection.id,
            }
        })
    }))
    const capabilityScore = (capability: ReturnType<typeof remoteActionCapability>): number =>
        capability === 'supported' ? 2 : capability === 'unknown' ? 1 : 0
    const otherMode: JellyfinRemoteAction = mode === 'play' ? 'open' : 'play'
    const heroScore = (pair: DevicePair): number =>
        (pair.device.isPlaying ? 4 : 0)
        + capabilityScore(remoteActionCapability(pair.device, mode)) * 2
        + capabilityScore(remoteActionCapability(pair.device, otherMode))
    const heroPair: DevicePair | null = flatOnline.find(pair => pair.lastUsed && remoteActionAttemptable(pair.device, mode))
        ?? [...flatOnline].sort((a, b) => heroScore(b) - heroScore(a))[0]
        ?? null
    const restPairs = heroPair === null
        ? flatOnline
        : flatOnline.filter(pair => !(pair.target.connection.id === heroPair.target.connection.id && pair.device.sessionId === heroPair.device.sessionId))
    const readyZeroViews = serverViews.filter(view => view.state?.status === 'ready' && view.onlineDevices.length === 0)
    const errorViews = serverViews.filter(view => view.state?.status === 'error')
    const loadingViews = serverViews.filter(view => view.state === undefined || view.state.status === 'loading')
    const jellyfinWebTargets = platforms.jellyfin.filter(({ connection }) => servesJellyfinWeb(connection))
    const dockCells = [
        ...(showStremio ? [dockCell({
            key: 'stremio',
            label: 'Stremio',
            badge: 'stremio://',
            logo: stremioLogo,
            lastUsed: remembered?.kind === 'stremio',
            ariaLabel: 'Open this title in the Stremio app',
            onClick: () => {
                if (openStremioDetail(item.type, appItemId)) { remember({ kind: 'stremio' }); close() }
                else setRowError({ message: 'This title cannot be opened in Stremio.' })
            },
        })] : []),
        ...(showStremio ? [dockCell({
            key: 'stremio-web',
            label: 'Stremio Web',
            badge: 'web',
            logo: stremioLogo,
            lastUsed: remembered?.kind === 'stremio-web',
            ariaLabel: 'Open this title in Stremio Web in the browser',
            onClick: () => {
                if (openStremioWebDetail(item.type, appItemId)) { remember({ kind: 'stremio-web' }); close() }
                else setRowError({ message: describePlayError(new PlayMenuError('popup-blocked'), 'web') })
            },
        })] : []),
        ...(showNuvio ? [dockCell({
            key: 'nuvio',
            label: 'Nuvio',
            badge: 'nuvio://',
            logo: nuvioLogo,
            lastUsed: remembered?.kind === 'nuvio',
            ariaLabel: 'Open this title in the Nuvio app on this device',
            onClick: () => {
                if (openNuvioDetail(item.type, appItemId)) { remember({ kind: 'nuvio' }); close() }
                else setRowError({ message: 'This title cannot be opened in Nuvio.' })
            },
        })] : []),
        ...jellyfinWebTargets.map(target => dockCell({
            key: `web:${target.connection.id}`,
            label: 'Jellyfin Web',
            badge: profileName(target),
            profile: target,
            logo: jellyfinLogo,
            ariaLabel: `Open Jellyfin Web for ${accountServerLabel(target)}`,
            disabled: pending !== null,
            onClick: () => void openWeb(target.connection),
        })),
    ]
    // Symmetric dock: 4 tiles sit 2x2 on phones and 4-across on desktop, so the
    // fourth tile is never an orphan on a second row.
    const dockColumns = dockCells.length >= 4
        ? 'grid-cols-2 sm:grid-cols-4'
        : dockCells.length === 3
            ? 'grid-cols-3'
            : dockCells.length === 2
                ? 'grid-cols-2'
                : 'grid-cols-1'

    const panelBody = (
        <>
            <div className="flex items-center gap-2 border-b border-border px-2.5 py-2">
                <div role="radiogroup" aria-label="Play mode" onKeyDown={onModeKeyDown} className="flex flex-1 rounded-full bg-muted p-0.5">
                    {(['play', 'open'] as const).map(value => (
                        <button
                            key={value}
                            type="button"
                            role="radio"
                            data-mode={value}
                            aria-checked={mode === value}
                            tabIndex={mode === value ? 0 : -1}
                            onClick={() => changeMode(value)}
                            className={cn(
                                'min-h-11 flex-1 rounded-full px-3 py-1.5 text-xs font-bold transition-colors sm:min-h-8',
                                mode === value ? 'bg-primary text-primary-foreground shadow' : 'text-muted-foreground hover:text-foreground',
                            )}
                        >
                            {value === 'play' ? 'Play' : 'Open details'}
                        </button>
                    ))}
                </div>
                <button
                    type="button"
                    aria-label="Refresh devices"
                    onClick={() => void refreshDevices(true)}
                    className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:h-8 sm:w-8"
                >
                    <AnimatedRefreshIcon isRefreshing={anyLoading} className="h-3.5 w-3.5" />
                </button>
                <button
                    type="button"
                    aria-label="Close"
                    onClick={close}
                    className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:hidden"
                >
                    <X className="h-4 w-4" />
                </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
                {rowError?.key === undefined && rowError?.message && (
                    <div data-feedback="error" className="mx-1 mb-1 rounded-xl bg-destructive/10 px-3 py-2 text-xs font-semibold text-destructive" aria-live="polite">
                        {rowError.message}
                    </div>
                )}
                {platforms.jellyfin.length > 0 && heroPair !== null && heroCard(heroPair)}
                {restPairs.length > 0 && (
                    <>
                        <div className="px-2 pb-1 pt-2 font-bold uppercase text-muted-foreground" style={{ ...META_TEXT, letterSpacing: '0.14em' }}>More Jellyfin Devices</div>
                        {restPairs.map(deviceRow)}
                    </>
                )}
                {errorViews.map(view => {
                    const label = accountServerLabel(view.target)
                    return (
                        <div key={`error:${view.target.connection.id}`} role="alert" className="mx-1.5 mb-1 flex items-center gap-2 rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">
                            <span className="min-w-0 flex-1 leading-snug"><strong>{label}:</strong> {view.state?.error ?? describePlayError(null, 'devices')}</span>
                            <button
                                type="button"
                                aria-label={`Retry ${label}`}
                                onClick={() => void refreshDevices(true, view.target.connection.id)}
                                className="min-h-11 shrink-0 rounded-full px-3 font-bold hover:bg-destructive/10 sm:min-h-8"
                            >
                                Retry
                            </button>
                        </div>
                    )
                })}
                {loadingViews.map(view => {
                    const label = accountServerLabel(view.target)
                    return (
                        <div key={`loading:${view.target.connection.id}`} className="flex items-center gap-2 px-2.5 py-2 text-xs text-muted-foreground">
                            <span className="h-2 w-2 shrink-0 rounded-full bg-warning" />
                            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                            <span className="truncate">Checking {label}</span>
                        </div>
                    )
                })}
                {readyZeroViews.length > 0 && (
                    <>
                        <button
                            type="button"
                            aria-expanded={showOfflineServers}
                            onClick={() => setShowOfflineServers(value => !value)}
                            className="flex min-h-11 w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-semibold text-muted-foreground transition-colors hover:bg-muted"
                        >
                            <span className="h-2 w-2 shrink-0 rounded-full bg-muted-foreground/45" />
                            <span className="flex-1">
                                {describeNoAvailablePlayersToggle(readyZeroViews.length)} · {showOfflineServers ? 'Hide' : 'Show'}
                            </span>
                            <ChevronDown className={cn('h-4 w-4 shrink-0 transition-transform', showOfflineServers && 'rotate-180')} />
                        </button>
                        {showOfflineServers && readyZeroViews.map(view => {
                            const label = accountServerLabel(view.target)
                            const accountName = profileName(view.target)
                            const offlineCount = view.devices.filter(device => !device.online).length
                            const silent = view.state?.silent ?? 0
                            return (
                                <div key={`offline:${view.target.connection.id}`} className="flex items-center gap-2 px-2.5 py-1.5">
                                    {profilePicture(view.target)}
                                    <span className="min-w-0 flex-1">
                                        <span className="block truncate text-xs font-semibold text-foreground">{label}</span>
                                        <span className="block break-words text-xs leading-snug text-muted-foreground">
                                            {describeNoAvailablePlayersDetail({ accountName, offlineCount, silent })}
                                        </span>
                                    </span>
                                    <button
                                        type="button"
                                        aria-label={`Refresh ${label}`}
                                        onClick={() => void refreshDevices(true, view.target.connection.id)}
                                        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:h-8 sm:w-8"
                                    >
                                        <AnimatedRefreshIcon isRefreshing={view.state?.status === 'loading'} className="h-3.5 w-3.5" />
                                    </button>
                                </div>
                            )
                        })}
                    </>
                )}
                {dockCells.length > 0 && (
                    <section className={cn('mt-1 pt-1', showAppsSection && platforms.jellyfin.length > 0 && 'border-t border-border')}>
                        <div className="px-2 pb-1 pt-2 font-bold uppercase text-muted-foreground" style={{ ...META_TEXT, letterSpacing: '0.14em' }}>Open in App</div>
                        <div className={cn('grid gap-2 px-1.5 pb-1', dockColumns)}>{dockCells}</div>
                    </section>
                )}
            </div>
            <div className="border-t border-border px-3 py-2 leading-relaxed text-muted-foreground" style={FINE_PRINT}>
                Remote control uses your signed-in Jellyfin session. App links open on this device.
            </div>
        </>
    )

    const spring = reducedMotion ? { duration: 0 } : { type: 'spring' as const, stiffness: 420, damping: 32 }

    return (
        <div
            ref={rootRef}
            className={cn('relative inline-flex', variant === 'hero' ? 'flex-1 sm:flex-none' : 'shrink-0', className)}
            style={variant === 'bar' ? { maxWidth: isPhone ? 190 : 260 } : undefined}
        >
            <button
                ref={buttonRef}
                type="button"
                data-theme-part="button"
                aria-hidden={ariaHidden}
                aria-label={sent ? sent.label : undefined}
                aria-haspopup="dialog"
                aria-expanded={open}
                aria-controls={open ? panelId : undefined}
                disabled={disabled}
                onClick={toggleOpen}
                onMouseEnter={schedulePrewarm}
                onFocus={schedulePrewarm}
                style={style}
                className={cn(pillBase, heroTone)}
            >
                {sent ? (
                    <>
                        <Check className={cn(iconClass, 'shrink-0')} />
                        <span className="truncate">{sent.badge}</span>
                    </>
                ) : (
                    <>
                        <Play className={cn(iconClass, 'shrink-0 fill-current')} />
                        <span>Play</span>
                        {item.name && <span className="sr-only">{item.name}</span>}
                    </>
                )}
            </button>

            <MobileSheet
                open={open && isPhone}
                onClose={close}
                sheetRef={attachPanel}
                id={panelId}
                tabIndex={-1}
                ariaLabel="Where to play"
                ariaModal
                dataThemePart="dialog"
                registerEscapeLayer
                sheetClassName="flex flex-col overflow-hidden text-foreground [--rx-dialog-shadow:0_-8px_32px_hsl(0_0%_0%/0.32)] focus:outline-none"
                sheetStyle={{ maxHeight: '82dvh', paddingBottom: 'env(safe-area-inset-bottom)' }}
            >
                {panelBody}
            </MobileSheet>

            {createPortal(
            <AnimatePresence>
                {open && !isPhone && panel && (
                    <m.div
                        key="panel"
                        ref={attachPanel}
                        id={panelId}
                        tabIndex={-1}
                        role="dialog"
                        aria-label="Where to play"
                        initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.72, y: panel.above ? 10 : -10 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.82, y: panel.above ? 8 : -8 }}
                        transition={spring}
                        style={{
                            position: 'fixed',
                            left: panel.left,
                            top: panel.top,
                            bottom: panel.bottom,
                            width: panel.width,
                            maxHeight: panel.maxHeight,
                            transformOrigin: `${panel.originX}px ${panel.above ? '100%' : '0px'}`,
                            zIndex: 70,
                            ...glassStyle,
                        }}
                        className="flex flex-col overflow-hidden rounded-2xl bg-popover text-foreground ring-1 ring-border backdrop-blur-xl focus:outline-none"
                    >
                        {panelBody}
                    </m.div>
                )}
            </AnimatePresence>,
            document.body,
            )}
        </div>
    )
}
