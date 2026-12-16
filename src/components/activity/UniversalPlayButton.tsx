import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { Check, Globe, Loader2, Monitor, Play, RefreshCw, Smartphone, Tv, X } from 'lucide-react'
import { cn, openStremioDetail } from '@/lib/utils'
import { rgbCss, type ArtworkChrome } from '@/lib/artwork-color'
import { useTheme } from '@/contexts/ThemeContext'
import { useAuthStore } from '@/store/authStore'
import { decrypt } from '@/lib/crypto'
import { getPlatformEntry } from '@/lib/platform-registry'
import type { Account } from '@/types/account'
import type { Connection } from '@/types/connection'
import type { JellyfinRemoteDevice, JellyfinRemoteItemMatch } from '@/lib/jellyfin/types'
import { openJellyfinSecret } from '@/lib/jellyfin/connection-data'
import { createJellyfinClient } from '@/lib/jellyfin/client'
import { effectivePlayType, looksLikeJellyfinItemId, parsePlayItemId, remoteDeviceIconKind, remoteItemType, sortRemoteDevices } from '@/lib/jellyfin/remote-play'
import {
    collectPlayPlatforms,
    findRememberedDevice,
    isAppDeepLinkId,
    loadRememberedTarget,
    openJellyfinWebDetail,
    openNuvioDetail,
    openStremioWebDetail,
    saveRememberedTarget,
    singleAppPlatform,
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

interface ConnectionDevices {
    status: 'loading' | 'ready' | 'error'
    devices: JellyfinRemoteDevice[]
    silent: number
    error?: string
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
const DEVICE_CACHE_MS = 30_000
const REMOTE_TIMEOUT_MS = 4000
const PANEL_OPEN_EVENT = 'aiomanager:play-panel-open'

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

function DeviceGlyph({ device }: { device: JellyfinRemoteDevice }) {
    const kind = remoteDeviceIconKind(device)
    const Icon = kind === 'tv' ? Tv : kind === 'phone' ? Smartphone : kind === 'desktop' ? Monitor : Globe
    return <Icon className="h-4 w-4 shrink-0" />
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
    const isPhone = useIsPhone()
    const reducedMotion = useReducedMotion()
    const platforms = useMemo(() => collectPlayPlatforms(accounts), [accounts])
    const singleApp = singleAppPlatform(platforms)
    const appLinkable = isAppDeepLinkId(item.itemId)
    const simple = singleApp !== null && appLinkable
    const playableType = item.type === 'movie' || item.type === 'series' || item.type === 'episode' || item.type === 'anime'
    const stremioFriendly = item.type === 'movie' || item.type === 'series' || item.type === 'anime'
    const showStremio = (platforms.stremio || stremioFriendly) && appLinkable
    const showNuvio = platforms.nuvio && appLinkable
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
    const [sent, setSent] = useState<{ key: string; label: string } | null>(null)
    const [rowError, setRowError] = useState<{ key?: string; message: string } | null>(null)
    const [panel, setPanel] = useState<PanelPosition | null>(null)

    const rootRef = useRef<HTMLDivElement>(null)
    const panelRef = useRef<HTMLDivElement>(null)
    const pendingRef = useRef(false)
    const refreshControllers = useRef<Map<string, AbortController>>(new Map())
    const sendControllers = useRef<Map<string, AbortController>>(new Map())
    const webController = useRef<AbortController | null>(null)
    const sentTimer = useRef<number | null>(null)
    const deviceCache = useRef<Map<string, number>>(new Map())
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
        cancelSentTimer()
        abortWork()
        setSent(null)
        setPending(null)
        setOpen(false)
        setRowError(null)
    }, [cancelSentTimer, abortWork])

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
        cancelSentTimer()
        abortWork()
        setOpen(false)
        setMode('play')
        setPending(null)
        setSent(null)
        setRowError(null)
        setDeviceState({})
        deviceCache.current.clear()
    }, [item.itemId, cancelSentTimer, abortWork])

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

    const refreshDevices = useCallback(async (force = false) => {
        const encryptionKey = useAuthStore.getState().encryptionKey
        const targets = platforms.jellyfin
        if (targets.length === 0) return
        for (const target of targets) refreshControllers.current.get(target.connection.id)?.abort()
        await Promise.all(targets.map(async ({ connection }) => {
            if (!force) {
                const readAt = deviceCache.current.get(connection.id)
                if (readAt !== undefined && Date.now() - readAt < DEVICE_CACHE_MS) return
            }
            const controller = new AbortController()
            refreshControllers.current.set(connection.id, controller)
            setDeviceState(previous => ({
                ...previous,
                [connection.id]: {
                    status: 'loading',
                    devices: previous[connection.id]?.devices ?? [],
                    silent: previous[connection.id]?.silent ?? 0,
                },
            }))
            if (!encryptionKey) {
                setDeviceState(previous => ({
                    ...previous,
                    [connection.id]: { status: 'error', devices: [], silent: 0, error: 'Unlock this workspace to use remote control' },
                }))
                return
            }
            try {
                const secret = await openJellyfinSecret(connection, value => decrypt(value, encryptionKey))
                if (controller.signal.aborted) return
                const client = createJellyfinClient(secret.baseUrl, { deviceId: secret.deviceId, timeoutMs: REMOTE_TIMEOUT_MS })
                const read = await client.readRemoteDevices(secret.accessToken, secret.userId, controller.signal)
                if (controller.signal.aborted) return
                deviceCache.current.set(connection.id, Date.now())
                setDeviceState(previous => ({
                    ...previous,
                    [connection.id]: { status: 'ready', devices: read.devices, silent: read.silentClients },
                }))
            } catch {
                if (controller.signal.aborted) return
                deviceCache.current.delete(connection.id)
                setDeviceState(previous => ({
                    ...previous,
                    [connection.id]: {
                        status: 'error',
                        devices: previous[connection.id]?.devices ?? [],
                        silent: 0,
                        error: 'Could not reach this media server',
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

    useEffect(() => () => {
        stopRefresh()
        abortWork()
        cancelSentTimer()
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
        setMode('play')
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

    const effectiveType = effectivePlayType(item.type, item.episode)

    const providerItem = () => {
        // Activity ids can look like `tt1234567:1:14` or `tmdb:1234:1:14`; the suffix carries the episode.
        const parsed = parsePlayItemId(item.itemId)
        const parsedTmdb = parsed.tmdbId !== undefined && /^\d+$/.test(parsed.tmdbId) ? Number(parsed.tmdbId) : undefined
        return {
            type: effectiveType,
            imdbId: parsed.imdbId,
            tmdbId: item.tmdbId ?? parsedTmdb,
            name: item.name,
            season: item.season ?? parsed.season,
            episode: item.episode ?? parsed.episode,
        }
    }

    /** Native Jellyfin id already recorded for this connection, if any. */
    const nativeItemId = (connectionId: string): string | null =>
        item.mediaTargets?.find(target => target.connectionId === connectionId)?.itemId ?? null

    const sendTo = async (connection: Connection, device: JellyfinRemoteDevice, sendMode: 'play' | 'open' = mode) => {
        const key = `${connection.id}:${device.sessionId}`
        // pending state only updates after a re-render; the ref blocks a second click in the same tick.
        if (pendingRef.current) return
        pendingRef.current = true
        setRowError(null)
        setPending(key)
        const controller = new AbortController()
        sendControllers.current.set(key, controller)
        try {
            const encryptionKey = useAuthStore.getState().encryptionKey
            if (!encryptionKey) throw new Error('Unlock this workspace to use remote control')
            const secret = await openJellyfinSecret(connection, value => decrypt(value, encryptionKey))
            const client = createJellyfinClient(secret.baseUrl, { deviceId: secret.deviceId })
            let target: JellyfinRemoteItemMatch | null = null
            const native = nativeItemId(connection.id)
            if (native !== null) {
                // Media targets already hold this server's native id: no /Items lookup at all.
                target = { itemId: native, itemType: remoteItemType(effectiveType), itemName: item.name }
            } else if (item.sourceConnectionId === connection.id && looksLikeJellyfinItemId(item.itemId)) {
                target = { itemId: item.itemId, itemType: remoteItemType(effectiveType), itemName: item.name }
            } else {
                target = await client.resolveItemIdByProvider(secret.accessToken, secret.userId, providerItem(), controller.signal, connection.mediaServer?.product)
            }
            if (target === null) throw new Error("This title isn't in your Jellyfin library")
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
            remember({ kind: 'jellyfin', connectionId: connection.id, deviceId: device.deviceId, deviceName: device.deviceName, client: device.client, mode: sendMode })
            setSent({ key, label: `Sent to ${device.deviceName}` })
            cancelSentTimer()
            sentTimer.current = window.setTimeout(() => {
                sentTimer.current = null
                setSent(null)
                setOpen(false)
            }, SENT_HOLD_MS)
        } catch (error) {
            if (!controller.signal.aborted) {
                setRowError({ key, message: error instanceof Error && error.message ? error.message : 'Could not reach that device' })
                void refreshDevices(true)
            }
        } finally {
            pendingRef.current = false
            sendControllers.current.delete(key)
            if (!controller.signal.aborted) setPending(current => current === key ? null : current)
        }
    }

    const openWeb = async (connection: Connection) => {
        const key = `web:${connection.id}`
        if (pendingRef.current) return
        pendingRef.current = true
        setRowError(null)
        setPending(key)
        webController.current?.abort()
        const controller = new AbortController()
        webController.current = controller
        try {
            const encryptionKey = useAuthStore.getState().encryptionKey
            if (!encryptionKey) throw new Error('Unlock this workspace to use remote control')
            const secret = await openJellyfinSecret(connection, value => decrypt(value, encryptionKey))
            if (controller.signal.aborted) return
            const client = createJellyfinClient(secret.baseUrl, { deviceId: secret.deviceId })
            let itemId: string | null = nativeItemId(connection.id)
            if (itemId === null && item.sourceConnectionId === connection.id && looksLikeJellyfinItemId(item.itemId)) itemId = item.itemId
            if (itemId === null) {
                const match = await client.resolveItemIdByProvider(secret.accessToken, secret.userId, providerItem(), controller.signal, connection.mediaServer?.product)
                itemId = match?.itemId ?? null
            }
            if (controller.signal.aborted) return
            if (itemId === null) throw new Error("This title isn't in your Jellyfin library")
            openJellyfinWebDetail(secret.baseUrl, itemId)
            close()
        } catch (error) {
            if (controller.signal.aborted) return
            setRowError({ message: error instanceof Error && error.message ? error.message : 'Could not open Jellyfin Web' })
        } finally {
            pendingRef.current = false
            if (webController.current === controller) webController.current = null
            if (!controller.signal.aborted) setPending(current => current === key ? null : current)
        }
    }

    if (!visible) return null

    const pillStyle = artworkChrome
        ? { background: rgbCss(artworkChrome.pill), color: rgbCss(artworkChrome.pillForeground) }
        : undefined
    const heroTone = 'bg-primary text-primary-foreground hover:bg-primary/90'
    const iconClass = variant === 'hero' ? 'h-4 w-4' : 'h-3.5 w-3.5'
    // 100% the original Apple TV Play pill: one continuous surface, no split.
    const pillBase = variant === 'hero'
        ? 'inline-flex h-11 flex-1 items-center justify-center gap-2.5 rounded-full px-7 text-sm font-bold shadow-xl transition-all active:scale-95 focus-visible:outline-none focus-visible:ring-2 sm:w-auto sm:flex-none sm:justify-start'
        : 'relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-4 text-xs font-bold shadow-md transition-transform active:scale-95 focus-visible:outline-none focus-visible:ring-2 sm:h-9 sm:px-5'

    if (simple) {
        return (
            <button
                ref={buttonRef}
                type="button"
                data-theme-part="button"
                aria-hidden={ariaHidden}
                disabled={disabled}
                style={{ ...style, ...pillStyle }}
                className={cn(pillBase, !artworkChrome && className)}
                onClick={() => {
                    if (singleApp === 'nuvio') {
                        remember({ kind: 'nuvio' })
                        openNuvioDetail(item.type, item.itemId)
                    } else {
                        remember({ kind: 'stremio' })
                        openStremioDetail(item.type, item.itemId)
                    }
                }}
            >
                <Play className={cn(iconClass, 'shrink-0 fill-current')} />
                Play
                {item.name && <span className="sr-only">{item.name}</span>}
            </button>
        )
    }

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

    const deviceRow = (connection: Connection, device: JellyfinRemoteDevice, lastUsed: boolean) => {
        const key = `${connection.id}:${device.sessionId}`
        const able = mode === 'play' ? device.canPlay : device.canOpen
        const isSending = pending === key
        const isSent = sent?.key === key
        const error = rowError?.key === key ? rowError.message : null
        const reason = mode === 'play' ? "Can't play remotely" : "Can't open remotely"
        return (
            <button
                key={key}
                type="button"
                disabled={!able || pending !== null}
                onClick={() => void sendTo(connection, device)}
                className={cn(
                    'group flex w-full items-center gap-3 rounded-2xl px-2.5 py-2 text-left transition-colors',
                    able ? 'hover:bg-muted' : 'cursor-default opacity-40',
                    isSent && 'bg-success/10',
                )}
            >
                <span className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground">
                    <DeviceGlyph device={device} />
                    <span
                        className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full"
                        style={{
                            background: device.online ? 'hsl(var(--success))' : 'hsl(var(--muted-foreground) / 0.35)',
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
                    <span className="truncate text-muted-foreground" style={META_TEXT}>
                        {device.client}{device.isPaused ? ' / Paused' : device.isPlaying ? ' / Playing now' : ''}
                    </span>
                    {error && <span className="mt-0.5 leading-snug text-destructive" style={META_TEXT} aria-live="polite">{error}</span>}
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                    {isSent
                        ? <span className="font-bold text-success" style={META_TEXT} aria-live="polite">{sent.label}</span>
                        : isSending
                            ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                            : able
                                ? <Play className="h-4 w-4 fill-current text-foreground" />
                                : <span className="text-right leading-tight text-muted-foreground" style={{ ...FINE_PRINT, maxWidth: 92 }}>{reason}</span>}
                </span>
            </button>
        )
    }

    const jellyfinSection = (target: { accountId: string; connection: Connection }) => {
        const connection = target.connection
        const state = deviceState[connection.id]
        const rawDevices = state === undefined ? [] : state.devices
        const rememberedHere = remembered?.kind === 'jellyfin' && remembered.connectionId === connection.id ? remembered : undefined
        const devices = sortRemoteDevices(rawDevices, rememberedHere)
        const onlineCount = devices.filter(device => device.online).length
        const rememberedDevice = rememberedHere === undefined ? null : findRememberedDevice(rememberedHere, rawDevices)
        return (
            <section key={connection.id} className="mb-1">
                <div className="flex items-center gap-2 px-2 pb-1 pt-2">
                    <span className="font-bold uppercase text-muted-foreground" style={{ ...META_TEXT, letterSpacing: '0.14em' }}>Jellyfin Devices</span>
                    <span className="truncate text-muted-foreground" style={META_TEXT}>{connectionLabel(connection)}</span>
                    {state?.status === 'ready' && (
                        <span className="ml-auto flex items-center gap-1 font-semibold text-success" style={FINE_PRINT}>
                            <span className="h-1.5 w-1.5 rounded-full bg-success" />
                            {onlineCount} online
                        </span>
                    )}
                </div>
                {state === undefined || (state.status === 'loading' && devices.length === 0) ? (
                    <div className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        Looking for devices
                    </div>
                ) : state.status === 'error' ? (
                    <div className="mx-2 rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">
                        {state.error}
                    </div>
                ) : devices.length === 0 ? (
                    <div className="mx-2 rounded-xl bg-muted px-3 py-3 text-xs leading-relaxed text-muted-foreground">
                        Open any Jellyfin app signed in as this account to cast here
                        {state.silent > 0 && <span className="block" style={META_TEXT}>{state.silent} client{state.silent === 1 ? '' : 's'} did not report a name</span>}
                    </div>
                ) : devices.map(device => deviceRow(connection, device, rememberedDevice?.sessionId === device.sessionId))}
                {state !== undefined && state.status === 'ready' && devices.length === 0 && servesJellyfinWeb(connection) && (
                    <button
                        type="button"
                        disabled={pending !== null}
                        onClick={() => void openWeb(connection)}
                        className="mx-2 mt-1 flex items-center gap-2 rounded-xl px-2 py-2 text-left text-xs font-semibold text-muted-foreground hover:bg-muted"
                    >
                        {pending === `web:${connection.id}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Globe className="h-3.5 w-3.5" />}
                        Open Jellyfin Web instead
                    </button>
                )}
            </section>
        )
    }

    const appRow = (options: { key: string; label: string; hint: string; badge: string; logo?: string; lastUsed?: boolean; onClick: () => void }) => (
        <button
            key={options.key}
            type="button"
            onClick={options.onClick}
            className="flex w-full items-center gap-3 rounded-2xl px-2.5 py-2 text-left transition-colors hover:bg-muted"
        >
            <span className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-white shadow-[inset_0_0_0_1px_rgba(0,0,0,0.10)]">
                {options.logo
                    ? <img src={options.logo} alt="" className="h-6 w-6 object-contain" />
                    : <Globe className="h-4 w-4 text-neutral-800" />}
            </span>
            <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-semibold text-foreground">{options.label}</span>
                    {options.lastUsed && (
                        <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 font-semibold tracking-wide text-muted-foreground" style={FINE_PRINT}>Last used</span>
                    )}
                </span>
                <span className="block truncate text-muted-foreground" style={META_TEXT}>{options.hint}</span>
            </span>
            <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 font-mono text-muted-foreground" style={FINE_PRINT}>{options.badge}</span>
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
        setMode(next)
        requestAnimationFrame(() => panelRef.current?.querySelector<HTMLElement>(`[data-mode="${next}"]`)?.focus())
    }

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
                            onClick={() => setMode(value)}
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
                    <RefreshCw className={cn('h-3.5 w-3.5', anyLoading && 'animate-spin')} />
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
                    <div className="mx-1 mb-1 rounded-xl bg-warning/10 px-3 py-2 text-xs text-warning" aria-live="polite">
                        {rowError.message}
                    </div>
                )}
                {platforms.jellyfin.map(jellyfinSection)}
                {(showStremio || showNuvio || showJellyfinWeb) && (
                    <section className={cn('mt-1 pt-1', showAppsSection && platforms.jellyfin.length > 0 && 'border-t border-border')}>
                        <div className="px-2 pb-1 pt-2 font-bold uppercase text-muted-foreground" style={{ ...META_TEXT, letterSpacing: '0.14em' }}>Open in App</div>
                        {showStremio && appRow({
                            key: 'stremio',
                            label: 'Stremio',
                            hint: 'Opens this title in the Stremio app',
                            badge: 'stremio://',
                            logo: stremioLogo,
                            lastUsed: remembered?.kind === 'stremio',
                            onClick: () => { remember({ kind: 'stremio' }); openStremioDetail(item.type, item.itemId); close() },
                        })}
                        {showStremio && appRow({
                            key: 'stremio-web',
                            label: 'Stremio Web',
                            hint: 'Opens in browser (web.stremio.com)',
                            badge: 'web',
                            logo: stremioLogo,
                            lastUsed: remembered?.kind === 'stremio-web',
                            onClick: () => { remember({ kind: 'stremio-web' }); openStremioWebDetail(item.type, item.itemId); close() },
                        })}
                        {showNuvio && appRow({
                            key: 'nuvio',
                            label: 'Nuvio',
                            hint: 'Local app deep link, not remote casting',
                            badge: 'nuvio://',
                            logo: nuvioLogo,
                            lastUsed: remembered?.kind === 'nuvio',
                            onClick: () => { remember({ kind: 'nuvio' }); openNuvioDetail(item.type, item.itemId); close() },
                        })}
                        {showJellyfinWeb && platforms.jellyfin.filter(({ connection }) => servesJellyfinWeb(connection)).map(({ connection }) => appRow({
                            key: `web:${connection.id}`,
                            label: 'Jellyfin Web',
                            hint: `Opens in the browser for ${connectionLabel(connection)}`,
                            badge: 'web',
                            logo: jellyfinLogo,
                            onClick: () => void openWeb(connection),
                        }))}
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
            style={variant === 'bar' ? { maxWidth: isPhone ? 190 : 260, ...style } : style}
        >
            <button
                ref={buttonRef}
                type="button"
                data-theme-part="button"
                aria-hidden={ariaHidden}
                aria-haspopup="dialog"
                aria-expanded={open}
                aria-controls={open ? panelId : undefined}
                disabled={disabled}
                onClick={toggleOpen}
                style={pillStyle}
                className={cn(pillBase, !artworkChrome && heroTone)}
            >
                {sent ? (
                    <>
                        <Check className={cn(iconClass, 'shrink-0')} />
                        <span className="truncate">{sent.label}</span>
                    </>
                ) : (
                    <>
                        <Play className={cn(iconClass, 'shrink-0 fill-current')} />
                        <span>Play</span>
                        {item.name && <span className="sr-only">{item.name}</span>}
                    </>
                )}
            </button>

            {createPortal(
            <AnimatePresence>
                {open && isPhone && (
                    <>
                        <motion.div
                            key="backdrop"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            transition={{ duration: reducedMotion ? 0 : 0.18 }}
                            onClick={close}
                            className="fixed inset-0 bg-background/70 backdrop-blur-sm"
                            style={{ zIndex: 60 }}
                        />
                        <motion.div
                            key="sheet"
                            ref={attachPanel}
                            id={panelId}
                            tabIndex={-1}
                            role="dialog"
                            aria-label="Where to play"
                            initial={{ y: '100%' }}
                            animate={{ y: 0 }}
                            exit={{ y: '100%' }}
                            transition={reducedMotion ? { duration: 0 } : { type: 'spring', stiffness: 420, damping: 34 }}
                            style={{ ...glassStyle, zIndex: 61, maxHeight: '82vh', paddingBottom: 'env(safe-area-inset-bottom)' }}
                            className="fixed inset-x-0 bottom-0 flex flex-col overflow-hidden rounded-t-3xl bg-popover text-foreground ring-1 ring-border backdrop-blur-xl focus:outline-none"
                        >
                            <div className="flex justify-center pb-1 pt-2.5">
                                <span className="h-1 w-9 rounded-full" style={{ background: 'hsl(var(--muted-foreground) / 0.3)' }} />
                            </div>
                            {panelBody}
                        </motion.div>
                    </>
                )}
                {open && !isPhone && panel && (
                    <motion.div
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
                    </motion.div>
                )}
            </AnimatePresence>,
            document.body,
            )}
        </div>
    )
}
