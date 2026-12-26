import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Loader2, Lock, MonitorSmartphone } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { JellyfinProfilePicture } from '@/components/providers/JellyfinProfilePicture'
import { cn, maskNameLevel } from '@/lib/utils'
import { maskIds } from '@/lib/mask-ids'
import { sanitizePlatformAvatarSrc } from '@/lib/connection-pictures/avatar-value'
import { jellyfinProfileImageUrl } from '@/lib/connection-pictures/jellyfin-avatar'
import { JellyfinClient, jellyfinSignInErrorMessage, normalizeJellyfinUrl, PIN_REJECTED_MESSAGE, type JellyfinSession } from '@/lib/jellyfin/session'
import { JellyfinError } from '@/lib/jellyfin/client'
import { runQuickConnect, quickConnectAttemptCurrent } from '@/lib/jellyfin/quick-connect'
import { parseJellyfinSecret } from '@/lib/jellyfin/connection-data'
import { decrypt } from '@/lib/crypto'
import { useAuthStore } from '@/store/authStore'
import { useAccountStore } from '@/store/accountStore'
import { useUIStore } from '@/store/uiStore'
import { isAIOStreamsAddon, parseAIOStreamsUrl, fetchAIOStreamsUser, getStoredAIOStreamsPassword } from '@/lib/aiostreams-utils'
import { isAIOMetadataAddon, parseAIOMetadataUrl, fetchAIOMetadataConfig, fetchAIOMetadataStatus, getStoredAIOMetadataPassword } from '@/lib/aiometadata-utils'
import { aiostreamsPinProblem, aiostreamsPinSignInPassword, aiostreamsQuickAddUsers } from '@/lib/aiostreams-profiles'

interface Props {
    open: boolean
    onOpenChange: (open: boolean) => void
    onComplete: (session: JellyfinSession) => Promise<void>
    reconnectCredentials?: string
    initialBaseUrl?: string
    initialUsername?: string
    expectedSignIn?: { baseUrl: string; username: string }
    accountId?: string
    onBackToPicker?: () => void
}

interface AddonUserSuggestion { id: string; name: string; provider: 'AIOStreams' | 'AIOMetadata'; baseUrl: string; username: string; password: string; locked?: boolean; avatar?: string }

interface DiscoveredUser { id: string; name: string; picture?: string }

// Fictitious sample values only — never a real user's name, password or server.
const RETRY_MESSAGE = 'Retrying addon user discovery…'

function safeAddonAvatar(value: unknown): string | undefined {
    const src = sanitizePlatformAvatarSrc(value)
    if (!src || src.startsWith('data:')) return src ?? undefined
    const url = new URL(src)
    return url.username || url.password ? undefined : src
}

function Example({ children }: { children: string }) {
    return <span className="rounded border border-border/40 bg-muted px-1 py-0.5 font-mono text-[10px]">{children}</span>
}

function CredentialHelp() {
    const [open, setOpen] = useState(false)
    return (
        <div data-theme-part="panel" className="rounded-xl border border-border/30 surface-well">
            <button
                type="button"
                data-theme-part="button"
                aria-expanded={open}
                onClick={() => setOpen(value => !value)}
                className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left"
            >
                <span className="text-xs font-semibold">Which username and password?</span>
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                    Examples for each app
                    <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', open && 'rotate-180')} />
                </span>
            </button>
            {open && (
                <div className="space-y-2.5 border-t border-border/30 px-3 py-3">
                    <p className="text-xs leading-relaxed text-muted-foreground">
                        Use the credentials for your media server, not your AIOManager vault password. The examples below are fictitious. Saving links the verified server user to the AIOManager account you are editing. Only the server address and session token are saved encrypted; your password is never saved.
                    </p>
                    <ul className="space-y-2 text-xs leading-relaxed text-muted-foreground">
                        <li>
                            <span className="font-medium text-foreground">Jellyfin server:</span> a user account created in your server's dashboard under Users. Example: username <Example>sonic</Example>, password <Example>matinee-tuesday-52</Example>. Leave the password blank only if that Jellyfin user has none. <a href="https://jellyfin.org/docs/general/server/users/" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">Official user guide</a>
                        </li>
                        <li>
                            <span className="font-medium text-foreground">AIOStreams:</span> open <strong className="font-medium text-foreground">Save &amp; Install → Jellyfin apps → Connect</strong>. With its plain Server address, such as <Example>https://aiostreams.example.com/jellyfin</Example>, enter the displayed configuration UUID or alias, for example <Example>media-room</Example>, or <Example>media-room/sonic</Example> for a household user. If you copied the full sign-in-picker address instead, keep it intact and enter the user's name, for example <Example>sonic</Example>. Use your configuration password, adding <Example>/PIN</Example> for a user with a PIN, for example <Example>bright-falcon-77/4821</Example>. <a href="https://docs.aiostreams.viren070.me/apps/jellyfin/#what-to-type-at-a-glance" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">What to type, at a glance</a>
                        </li>
                        <li>
                            <span className="font-medium text-foreground">AIOMetadata:</span> open your configuration, save, then click <strong className="font-medium text-foreground">Jellyfin</strong> next to Install. Copy its full server address, such as <Example>https://aiometa.example.com/jellyfin/1a2b3c</Example>. Enter a username from that configuration's client sign-in list — example <Example>alex</Example> — and your configuration password or the separate client password from the Jellyfin dialog, for example <Example>quiet-orbit-64</Example>. <a href="https://github.com/cedya77/aiometadata/blob/dev/docs/jellyfin.md" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">Official Jellyfin guide</a>
                        </li>
                    </ul>
                </div>
            )}
        </div>
    )
}

export function JellyfinSetupDialog({ open, onOpenChange, onComplete, reconnectCredentials, initialBaseUrl = '', initialUsername = '', expectedSignIn, accountId, onBackToPicker }: Props) {
    const account = useAccountStore(state => accountId ? state.accounts.find(item => item.id === accountId) : undefined)
    const hasProviderAddons = !!account?.addons.some(addon => isAIOStreamsAddon(addon) || isAIOMetadataAddon(addon))
    const encryptionKey = useAuthStore(state => state.encryptionKey)
    const [baseUrl, setBaseUrl] = useState(initialBaseUrl)
    const [loadingAddress, setLoadingAddress] = useState(!!reconnectCredentials)
    const [method, setMethod] = useState<'password' | 'token' | 'quickconnect'>('password')
    const [username, setUsername] = useState(initialUsername)
    const [password, setPassword] = useState('')
    const [pinUser, setPinUser] = useState('')
    const [pin, setPin] = useState('')
    const [pinError, setPinError] = useState<'' | 'missing' | 'short' | 'rejected'>('')
    const pinInput = useRef<HTMLInputElement>(null)
    const [accessToken, setAccessToken] = useState('')
    const [userId, setUserId] = useState('')
    const [session, setSession] = useState<JellyfinSession | null>(null)
    const [discoveredUsers, setDiscoveredUsers] = useState<DiscoveredUser[]>([])
    const [discoveringUsers, setDiscoveringUsers] = useState(false)
    const [discoveryMessage, setDiscoveryMessage] = useState('')
    const [addonSuggestions, setAddonSuggestions] = useState<AddonUserSuggestion[]>([])
    const [aiomAddonPassword, setAIOMAddonPassword] = useState('')
    const [aiomNeedsAddonPassword, setAIOMNeedsAddonPassword] = useState(false)
    const [discoveryNonce, setDiscoveryNonce] = useState(0)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [quickConnectPhase, setQuickConnectPhase] = useState<'idle' | 'pending' | 'expired'>('idle')
    const [quickConnectCode, setQuickConnectCode] = useState('')
    const [quickConnectDeadline, setQuickConnectDeadline] = useState(0)
    const [quickConnectRemaining, setQuickConnectRemaining] = useState('')
    const [quickConnectUnavailable, setQuickConnectUnavailable] = useState(false)
    const quickConnectRequest = useRef<AbortController | null>(null)
    const quickConnectGeneration = useRef(0)
    const isPrivacyModeEnabled = useUIStore(s => s.isPrivacyModeEnabled)
    const privacyLevelNames = useUIStore(s => s.privacyLevelNames)
    const namePrivacyLevel = isPrivacyModeEnabled ? privacyLevelNames : 0
    const running = useRef(false)
    const request = useRef<AbortController | null>(null)
    const dialogRef = useRef<HTMLDivElement>(null)
    const discoveryRequest = useRef<AbortController | null>(null)
    const discoveryGeneration = useRef(0)
    const baseUrlRef = useRef(initialBaseUrl)
    useEffect(() => { baseUrlRef.current = baseUrl }, [baseUrl])
    useEffect(() => () => { request.current?.abort(); discoveryRequest.current?.abort(); quickConnectRequest.current?.abort() }, [])
    useEffect(() => { if (!open) { setPinUser(''); setPin(''); setPinError('') } }, [open])
    // Addon discovery is explicitly retried after the optional AIOM password is entered.
    useEffect(() => {
        if (!open || !account || !accountId) return
        let cancelled = false
        const load = async () => {
            const suggestions: AddonUserSuggestion[] = []
            let needsAddonPassword = false
            await Promise.all((account.addons || []).filter(addon => addon.flags?.enabled !== false).map(async addon => {
                try {
                    if (isAIOStreamsAddon(addon)) {
                        const parsed = parseAIOStreamsUrl(addon.transportUrl)
                        const password = parsed && getStoredAIOStreamsPassword(parsed.baseUrl, parsed.uuid)
                        if (!parsed || !password) return
                        const result = await fetchAIOStreamsUser(parsed.baseUrl, parsed.uuid, password)
                        for (const profile of aiostreamsQuickAddUsers(result.userData)) {
                            suggestions.push({ id: profile.owner ? `aios:primary:${parsed.uuid}` : `aios:${parsed.uuid}:${profile.id}`, name: profile.name, provider: 'AIOStreams', baseUrl: `${parsed.baseUrl}/jellyfin`, username: profile.owner ? parsed.uuid : `${parsed.uuid}/${profile.id}`, password, locked: profile.locked, avatar: safeAddonAvatar(profile.avatar) })
                        }
                    } else if (isAIOMetadataAddon(addon)) {
                        const parsed = parseAIOMetadataUrl(addon.transportUrl)
                        const password = parsed && getStoredAIOMetadataPassword(parsed.baseUrl, parsed.uuid)
                        if (!parsed || !password) return
                        const status = await fetchAIOMetadataStatus(parsed.baseUrl)
                        if (status?.requiresAddonPassword === true && !aiomAddonPassword.trim()) {
                            needsAddonPassword = true
                            return
                        }
                        const config = await fetchAIOMetadataConfig(parsed.baseUrl, parsed.uuid, password, aiomAddonPassword.trim() || undefined)
                        const users = Array.isArray(config.jellyfinUsers) ? config.jellyfinUsers : []
                        const configuredName = typeof config.jellyfinUserName === 'string' ? config.jellyfinUserName.trim() : ''
                        if (users.length === 0 && configuredName) {
                            suggestions.push({ id: `aiom:${parsed.uuid}:configured`, name: configuredName, provider: 'AIOMetadata', baseUrl: `${parsed.baseUrl}/jellyfin/${parsed.uuid}`, username: configuredName, password, avatar: safeAddonAvatar(config.jellyfinUserAvatar) })
                        }
                        for (const entry of users) {
                            if (!entry || typeof entry !== 'object') continue
                            const person = entry as Record<string, unknown>
                            if (typeof person.name === 'string' && person.name.trim()) suggestions.push({ id: `aiom:${parsed.uuid}:${String(person.id || person.name)}`, name: person.name.trim(), provider: 'AIOMetadata', baseUrl: `${parsed.baseUrl}/jellyfin/${parsed.uuid}`, username: person.name.trim(), password, avatar: safeAddonAvatar(person.avatar) })
                        }
                    }
                } catch { /* unavailable addon config stays out of the picker */ }
            }))
            if (!cancelled) {
                setDiscoveryMessage(message => message === RETRY_MESSAGE ? '' : message)
                setAIOMNeedsAddonPassword(needsAddonPassword)
                setAddonSuggestions(suggestions.filter((item, index, all) => all.findIndex(other => other.provider === item.provider && other.baseUrl === item.baseUrl && other.username.toLowerCase() === item.username.toLowerCase()) === index))
            }
        }
        void load()
        return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, account, accountId, discoveryNonce])
    useEffect(() => {
        if (!reconnectCredentials) return
        if (!encryptionKey) {
            setBaseUrl(''); setLoadingAddress(false); setPinUser(''); setPin(''); setPinError('')
            setError('Unlock your vault to load the saved server address.')
            return
        }
        let cancelled = false
        setLoadingAddress(true)
        void decrypt(reconnectCredentials, encryptionKey).then(value => {
            const saved = parseJellyfinSecret(value)
            if (!cancelled) { setBaseUrl(saved.baseUrl); setError(''); setPinUser(''); setPin(''); setPinError('') }
        }).catch(() => {
            if (!cancelled) setError('The saved server address could not be loaded. Enter the complete address to reconnect.')
        }).finally(() => { if (!cancelled) setLoadingAddress(false) })
        return () => { cancelled = true }
    }, [reconnectCredentials, encryptionKey])

    const resetQuickConnect = () => {
        quickConnectGeneration.current++
        quickConnectRequest.current?.abort()
        quickConnectRequest.current = null
        setQuickConnectPhase('idle'); setQuickConnectCode(''); setQuickConnectDeadline(0); setQuickConnectRemaining(''); setQuickConnectUnavailable(false)
    }

    const clearPin = () => { setPinUser(''); setPin(''); setPinError('') }
    const clearPinEntry = () => { setPin(''); setPinError('') }

    const close = (value: boolean) => {
        if (running.current) return
        if (!value) {
            discoveryGeneration.current++
            discoveryRequest.current?.abort()
            resetQuickConnect()
            clearPin()
            setBaseUrl(''); setUsername(''); setPassword(''); setAccessToken(''); setUserId('')
            setSession(null); setError(''); setMethod('password'); setDiscoveredUsers([]); setDiscoveryMessage(''); setAddonSuggestions([]); setAIOMAddonPassword(''); setAIOMNeedsAddonPassword(false); setDiscoveryNonce(0)
        }
        onOpenChange(value)
    }
    const submit = async () => {
        if (running.current || loadingAddress || (reconnectCredentials && !encryptionKey)) return
        if (!session && method === 'quickconnect') return
        const pinSignIn = !session && method === 'password' && !!pinUser
        const signInPassword = pinSignIn ? aiostreamsPinSignInPassword(password, pin) : password
        if (signInPassword === null) {
            setError(''); setPinError(aiostreamsPinProblem(pin) ?? 'missing')
            pinInput.current?.focus()
            return
        }
        running.current = true; setBusy(true); setError(''); setPinError('')
        const controller = new AbortController()
        request.current = controller
        try {
            if (session) {
                await onComplete(session)
                running.current = false
                close(false)
            } else {
                if (expectedSignIn) {
                    if (normalizeJellyfinUrl(baseUrl) !== normalizeJellyfinUrl(expectedSignIn.baseUrl)) throw new Error('Sign in using the server address from this setup before saving the connection.')
                    if (method !== 'password' || username.trim().toLowerCase() !== expectedSignIn.username.trim().toLowerCase()) throw new Error('Sign in as the household user selected in this setup. Use the prefilled username.')
                }
                const result = await new JellyfinClient(baseUrl, crypto.randomUUID()).signIn({ baseUrl, method, username, password: signInPassword, accessToken, userId }, controller.signal)
                controller.signal.throwIfAborted()
                setPassword(''); setPin(''); setAccessToken(''); setSession(result)
                // Disabling the fieldset drops focus to <body>; restore it so Escape still works.
                requestAnimationFrame(() => dialogRef.current?.focus())
            }
        } catch (err) {
            if (controller.signal.aborted) return
            const message = jellyfinSignInErrorMessage(err, { method, userId, pinLocked: pinSignIn })
            if (message === PIN_REJECTED_MESSAGE) setPinError('rejected')
            setError(message)
        }
        finally { request.current = null; running.current = false; if (!controller.signal.aborted) setBusy(false) }
    }

    const discoverUsers = async () => {
        if (discoveringUsers || busy || !baseUrl.trim()) return
        const targetBaseUrl = baseUrl
        const generation = ++discoveryGeneration.current
        setDiscoveringUsers(true); setDiscoveryMessage(''); setError('')
        const controller = new AbortController()
        discoveryRequest.current = controller
        try {
            const users = await new JellyfinClient(targetBaseUrl, crypto.randomUUID()).listPublicUsers(controller.signal)
            if (generation !== discoveryGeneration.current || targetBaseUrl !== baseUrl) return
            const usable: DiscoveredUser[] = users.flatMap(user =>
                typeof user.Name === 'string' && user.Name.trim()
                    ? [{ id: user.Id, name: user.Name, picture: jellyfinProfileImageUrl(targetBaseUrl, user.Id, user.PrimaryImageTag) }]
                    : [],
            )
            setDiscoveredUsers(usable)
            setDiscoveryMessage(usable.length > 0 ? `${usable.length} user${usable.length === 1 ? '' : 's'} found. Choose one to prefill the sign-in.` : 'No public users were returned. Enter the username manually.')
        } catch (err) {
            if (generation !== discoveryGeneration.current || targetBaseUrl !== baseUrl) return
            setDiscoveredUsers([])
            setDiscoveryMessage(err instanceof Error ? 'This endpoint does not expose a public user list. Enter the username manually.' : 'User discovery was unavailable. Enter the username manually.')
        } finally {
            if (discoveryRequest.current === controller) discoveryRequest.current = null
            if (generation === discoveryGeneration.current) setDiscoveringUsers(false)
        }
    }

    const startQuickConnect = async () => {
        if (!baseUrl.trim() || quickConnectPhase === 'pending') return
        const targetBaseUrl = baseUrl
        let normalizedBaseUrl: string
        try {
            normalizedBaseUrl = normalizeJellyfinUrl(targetBaseUrl)
        } catch (err) {
            setError(jellyfinSignInErrorMessage(err, { method: 'quickconnect' }))
            return
        }
        const generation = ++quickConnectGeneration.current
        // Attempt identity: attempt id plus server. Rechecked after every
        // await so a late approval can never land on another selection.
        const attempt = { generation, baseUrl: normalizedBaseUrl }
        const stale = () => !quickConnectAttemptCurrent(attempt, quickConnectGeneration.current, baseUrlRef.current)
        const controller = new AbortController()
        quickConnectRequest.current = controller
        setError(''); setQuickConnectUnavailable(false); setQuickConnectCode(''); setQuickConnectRemaining(''); setQuickConnectDeadline(0)
        clearPinEntry()
        setMethod('quickconnect')
        setQuickConnectPhase('pending')
        try {
            const client = new JellyfinClient(targetBaseUrl, crypto.randomUUID())
            const outcome = await runQuickConnect(client, {
                signal: controller.signal,
                onCode: (code, expiresAt) => {
                    if (stale()) return
                    setQuickConnectCode(code); setQuickConnectDeadline(expiresAt)
                },
            })
            if (stale()) return
            if (outcome.kind === 'unavailable') {
                setQuickConnectUnavailable(true)
                setQuickConnectPhase('idle')
                setMethod('password')
                return
            }
            if (outcome.kind === 'expired') { setQuickConnectPhase('expired'); return }
            // The secret flows from the approval straight into the sign-in that
            // consumes it; it is never kept in component state or storage.
            const result = await client.signIn({ baseUrl: targetBaseUrl, method: 'quickconnect', quickConnectSecret: outcome.secret }, controller.signal)
            controller.signal.throwIfAborted()
            if (stale()) return
            if (result.secret.baseUrl !== attempt.baseUrl) return
            setSession(result)
            setQuickConnectPhase('idle'); setQuickConnectCode(''); setQuickConnectDeadline(0)
        } catch (err) {
            if (controller.signal.aborted || stale()) return
            if (err instanceof JellyfinError && err.kind === 'aborted') return
            setQuickConnectPhase('idle')
            setError(jellyfinSignInErrorMessage(err, { method: 'quickconnect' }))
        } finally {
            if (quickConnectRequest.current === controller) quickConnectRequest.current = null
        }
    }

    useEffect(() => {
        if (quickConnectPhase !== 'pending' || !quickConnectDeadline) return
        const tick = () => {
            const totalSeconds = Math.max(0, Math.floor((quickConnectDeadline - Date.now()) / 1000))
            setQuickConnectRemaining(`${Math.floor(totalSeconds / 60)}:${totalSeconds % 60 < 10 ? '0' : ''}${totalSeconds % 60}`)
            if (quickConnectDeadline <= Date.now()) {
                quickConnectGeneration.current++
                quickConnectRequest.current?.abort()
                quickConnectRequest.current = null
                setQuickConnectPhase('expired')
                setQuickConnectCode(''); setQuickConnectDeadline(0)
            }
        }
        tick()
        const timer = setInterval(tick, 1000)
        return () => clearInterval(timer)
    }, [quickConnectPhase, quickConnectDeadline])

    const selectMethod = (next: 'password' | 'token') => {
        if (method === 'quickconnect') resetQuickConnect()
        if (next !== method) clearPinEntry()
        setMethod(next)
    }

    const backFromSession = () => {
        const wasQuickConnect = session?.identity.authMethod === 'quickconnect'
        setSession(null)
        clearPin()
        if (wasQuickConnect) { resetQuickConnect(); setMethod('password') }
    }

    const quickConnectSubmitting = !session && method === 'quickconnect' && quickConnectPhase === 'pending'
    const verifiedServerName = session?.identity.serverName?.trim()
    const distinctVerifiedServerName = verifiedServerName && verifiedServerName !== session?.identity.productName ? verifiedServerName : ''
    let submitLabel = session ? 'Save connection' : 'Verify sign-in'
    if (busy) submitLabel = session ? 'Saving…' : 'Connecting…'
    if (quickConnectSubmitting) submitLabel = 'Waiting…'
    if (loadingAddress) submitLabel = 'Loading address…'

    return <Dialog open={open} onOpenChange={close}>
        <DialogContent ref={dialogRef} tabIndex={-1}>
            <DialogHeader>
                <DialogTitle>Connect Jellyfin</DialogTitle>
                <DialogDescription>Works with Jellyfin, AIOStreams (AIOS) and AIOMetadata (AIOM). Features depend on the server.</DialogDescription>
            </DialogHeader>
            <form className="min-w-0 space-y-4" onSubmit={event => { event.preventDefault(); event.stopPropagation(); void submit() }}>
                {session ? <div className="space-y-2 text-sm">
                    <p className="font-medium">{session.identity.productName}</p>
                    {distinctVerifiedServerName && <p className="break-words text-muted-foreground">{distinctVerifiedServerName}</p>}
                    <p>Remote user: {maskNameLevel(session.identity.userName, namePrivacyLevel)}</p>
                    {!isPrivacyModeEnabled && <p className="break-all font-mono text-xs text-muted-foreground">User ID: {maskIds(session.identity.userId)}</p>}
                    <p className="text-muted-foreground">Confirm this is the user whose media you want to read. The server address and token are saved encrypted. {pinUser && session.identity.authMethod === 'password' ? 'Your password and PIN are never saved.' : 'Your password is never saved.'}</p>
                    {session.identity.authMethod === 'quickconnect' && <p className="flex items-center gap-1.5 text-xs text-success"><Check className="h-3.5 w-3.5" />Approved with Quick Connect in your Jellyfin app.</p>}
                </div> : <fieldset disabled={busy || loadingAddress} className="min-w-0 space-y-3">
                    {hasProviderAddons && <div className="min-w-0 space-y-2 rounded-xl border border-primary/30 bg-primary/5 p-3"><p className="text-sm font-medium">From the installed AIOS / AIOM addons on this account</p>{addonSuggestions.length > 0 ? <><p className="text-xs leading-relaxed text-muted-foreground">Choose a user from the AIOStreams and AIOMetadata addons already installed on this AIOManager account.</p><div className="grid min-w-0 gap-2 sm:grid-cols-2">
                        {addonSuggestions.map(suggestion => (
                            <button
                                type="button"
                                key={suggestion.id}
                                className="flex min-h-11 min-w-0 w-full items-center gap-2.5 rounded-lg border border-border/40 surface-card px-3 py-2 text-left hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                onClick={() => {
                                    discoveryGeneration.current++
                                    discoveryRequest.current?.abort()
                                    resetQuickConnect()
                                    setDiscoveringUsers(false)
                                    setBaseUrl(suggestion.baseUrl)
                                    setUsername(suggestion.username)
                                    setPassword(suggestion.password)
                                    setPin('')
                                    setPinError('')
                                    setPinUser(suggestion.locked ? suggestion.name : '')
                                    setMethod('password')
                                    setQuickConnectUnavailable(false)
                                    setDiscoveredUsers([])
                                    setDiscoveryMessage(suggestion.locked
                                        ? `${suggestion.provider} user selected. Enter the user PIN, then verify sign-in.`
                                        : `${suggestion.provider} user selected. Verify sign-in to continue.`)
                                }}
                            >
                                <JellyfinProfilePicture name={suggestion.name} account={{ name: suggestion.name, avatar: suggestion.avatar }} />
                                <span className="min-w-0 flex-1">
                                    <span className="block truncate text-sm font-medium">{maskNameLevel(suggestion.name, namePrivacyLevel)}</span>
                                    <span className="mt-0.5 flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                                        <span className="truncate">{suggestion.provider}{namePrivacyLevel === 0 && ` · ${maskIds(suggestion.username)}`}</span>
                                        {suggestion.locked && <span className="flex shrink-0 items-center gap-1">· <Lock className="h-3 w-3" />PIN</span>}
                                    </span>
                                </span>
                            </button>
                        ))}
                    </div></> : <><p className="rounded-lg border border-dashed border-border/50 px-3 py-3 text-xs leading-relaxed text-muted-foreground">{aiomNeedsAddonPassword ? 'AIOMetadata needs its separate addon password before its users can be listed.' : 'AIOS/AIOM addons are installed, but no users could be loaded yet.'}</p><div className="flex min-w-0 gap-2"><Input className="min-w-0 flex-1" type="password" aria-label="AIOMetadata addon password" placeholder="AIOMetadata addon password (if required)" value={aiomAddonPassword} onChange={event => setAIOMAddonPassword(event.target.value)} /><Button type="button" variant="outline" className="shrink-0" onClick={() => { setDiscoveryMessage(RETRY_MESSAGE); setDiscoveryNonce(value => value + 1) }}>Retry</Button></div></>}</div>}
                    <div className="space-y-1"><Label htmlFor="jf-address">Full server address</Label><div className="flex min-w-0 gap-2"><Input className="min-w-0 flex-1" id="jf-address" type="url" required value={baseUrl} disabled={method === 'quickconnect'} onChange={e => { discoveryGeneration.current++; discoveryRequest.current?.abort(); clearPin(); setBaseUrl(e.target.value); setDiscoveredUsers([]); setDiscoveryMessage(''); setDiscoveringUsers(false); setQuickConnectUnavailable(false) }} placeholder="https://server.example/jellyfin" autoComplete="off" /><Button className="shrink-0" type="button" variant="outline" disabled={busy || discoveringUsers || !baseUrl.trim() || method === 'quickconnect'} onClick={() => void discoverUsers()}>{discoveringUsers ? 'Finding…' : 'Find users'}</Button></div></div>
                    <p className="text-xs text-muted-foreground">Keep the complete configuration path supplied by your server. Sign-in runs directly in your browser.</p>
                    {discoveredUsers.length > 0 && (
                        <div className="space-y-1">
                            <p id="jf-discovered-user" className="text-sm font-medium">Choose a discovered user</p>
                            <div role="group" aria-labelledby="jf-discovered-user" className="grid min-w-0 gap-2 sm:grid-cols-2">
                                {discoveredUsers.map(user => (
                                    <button
                                        type="button"
                                        key={user.id}
                                        aria-pressed={username === user.name}
                                        onClick={() => { clearPin(); setUsername(user.name) }}
                                        className="flex min-h-11 min-w-0 items-center gap-2 rounded-lg border border-border/40 surface-card px-2.5 py-1.5 text-left text-sm hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-primary/60 aria-pressed:bg-primary/5"
                                    >
                                        <JellyfinProfilePicture name={user.name} src={user.picture} />
                                        <span className="truncate">{maskNameLevel(user.name, namePrivacyLevel)}</span>
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}
                    {discoveryMessage && <p className="text-xs text-muted-foreground" role="status">{discoveryMessage}</p>}
                    {!expectedSignIn && <div className="flex flex-wrap gap-2" role="group" aria-label="Sign-in method">
                        <Button type="button" variant={method === 'password' ? 'default' : 'outline'} onClick={() => selectMethod('password')}>Username &amp; password</Button>
                        <Button type="button" variant={method === 'quickconnect' ? 'default' : 'outline'} disabled={quickConnectUnavailable} onClick={() => void startQuickConnect()}>Quick Connect</Button>
                        <Button type="button" variant={method === 'token' ? 'default' : 'outline'} onClick={() => selectMethod('token')}>Token / API key</Button>
                    </div>}
                    {quickConnectUnavailable && <p className="text-xs text-muted-foreground" role="status">This server doesn't offer Quick Connect. Password sign-in still works.</p>}
                    {method === 'quickconnect' ? <>
                        {quickConnectPhase === 'pending' && quickConnectCode && <div className="space-y-2">
                            <p className="text-xs leading-relaxed text-muted-foreground">Approve this code in your Jellyfin app; AIOManager connects on its own.</p>
                            <div className="rounded-xl border border-border/40 surface-well px-4 py-3" data-theme-part="panel">
                                <div className="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
                                    <span>Enter this code in your Jellyfin app</span>
                                    <span className="font-mono text-[11px]">{quickConnectRemaining}</span>
                                </div>
                                <p className="py-3 text-center font-mono text-3xl font-bold tracking-[0.14em]">{quickConnectCode}</p>
                                <p className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />Waiting for approval…</p>
                                <p className="mt-3 flex items-start gap-2 text-xs leading-relaxed text-muted-foreground"><MonitorSmartphone className="mt-0.5 h-4 w-4 shrink-0" /><span>Works from <strong className="font-medium text-foreground">Odin</strong>, <strong className="font-medium text-foreground">Swiftfin</strong>, the <strong className="font-medium text-foreground">Jellyfin web dashboard</strong>, and the <strong className="font-medium text-foreground">AIOStreams / AIOMetadata</strong> apps.</span></p>
                            </div>
                        </div>}
                        {quickConnectPhase === 'expired' && <p role="alert" className="text-sm text-destructive">This code expired. Start again to get a new one.</p>}
                    </> : method === 'password' ? <>
                        <div className="space-y-1"><Label htmlFor="jf-username">Server username</Label><Input id="jf-username" required value={username} onChange={e => { clearPin(); setUsername(e.target.value) }} placeholder="e.g. sonic, media-room or media-room/sonic" autoComplete="username" /></div>
                        <div className="space-y-1"><Label htmlFor="jf-password">Password</Label><Input id="jf-password" type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="Blank if this user has none" autoComplete="current-password" /></div>
                        {pinUser && <div className="space-y-1"><Label htmlFor="jf-pin">User PIN</Label><Input ref={pinInput} id="jf-pin" type="password" inputMode="numeric" value={pin} onChange={e => { setPin(e.target.value.replace(/\D/g, '').slice(0, 12)); if (pinError) setPinError('') }} autoComplete="off" data-1p-ignore data-lpignore="true" data-bwignore="true" data-form-type="other" aria-invalid={pinError ? true : undefined} aria-describedby={pinError === 'missing' || pinError === 'short' ? 'jf-pin-missing jf-pin-help' : 'jf-pin-help'} className={cn(pinError && 'border-destructive focus-visible:border-destructive focus-visible:ring-destructive/20')} />{(pinError === 'missing' || pinError === 'short') && <p id="jf-pin-missing" role="alert" className="text-xs font-medium text-destructive">{pinError === 'short' ? 'The PIN is 4 to 12 digits.' : "Enter this user's PIN."}</p>}<p id="jf-pin-help" className="text-xs leading-relaxed text-muted-foreground">{maskNameLevel(pinUser, namePrivacyLevel)} is locked with a PIN in AIOStreams. It is used for this sign-in only.</p></div>}
                        {!expectedSignIn && !quickConnectUnavailable && <p className="text-xs leading-relaxed text-muted-foreground">Quick Connect signs you in without typing your password here.</p>}
                    </> : <>
                        <div className="space-y-1"><Label htmlFor="jf-token">Session token or API key</Label><Input id="jf-token" type="password" required value={accessToken} onChange={e => setAccessToken(e.target.value)} autoComplete="off" /></div>
                        <div className="space-y-1"><Label htmlFor="jf-userid">Remote user ID (required for API keys)</Label><Input id="jf-userid" value={userId} onChange={e => setUserId(e.target.value)} autoComplete="off" /></div>
                        <p className="text-xs text-muted-foreground">Session tokens can identify their user automatically. For an API key, select a specific user by ID; AIOManager verifies that user before saving.</p>
                    </>}
                </fieldset>}
                {!session && method !== 'quickconnect' && <CredentialHelp />}
                {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
                <DialogFooter>
                    {onBackToPicker && !session && <Button type="button" variant="outline" disabled={busy || discoveringUsers} onClick={() => { close(false); onBackToPicker() }}>Back to connection picker</Button>}
                    <Button type="button" variant="subtle" disabled={busy} onClick={() => close(false)}>Cancel</Button>
                    {session && <Button type="button" variant="outline" disabled={busy} onClick={backFromSession}>Back</Button>}
                    {method === 'quickconnect' && quickConnectPhase === 'expired'
                        ? <Button type="button" disabled={!baseUrl.trim()} onClick={() => void startQuickConnect()}>Try again</Button>
                        : <Button type="submit" disabled={busy || discoveringUsers || loadingAddress || quickConnectSubmitting || (!!reconnectCredentials && !encryptionKey)}>{submitLabel}</Button>}
                </DialogFooter>
            </form>
        </DialogContent>
    </Dialog>
}
