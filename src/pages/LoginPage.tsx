import { Suspense, useState, useEffect, useRef } from 'react'
import { useSyncAuth } from '@/store/sync-auth-slice'
import { captureSyncOwnership, syncRuntime, type SyncOwnership } from '@/store/sync-store-helpers'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Rocket, Lock, Key, LogIn, Eye, EyeOff, ShieldAlert, UserRound, Fingerprint, LoaderCircle } from 'lucide-react'
import { toast } from '@/hooks/use-toast'
import { useSearchParams, useNavigate, Link } from 'react-router-dom'
import { useTheme } from '@/contexts/ThemeContext'
import { BrandLogo } from '@/components/common/BrandLogo'
import { guardedImport, lazyChunk } from '@/lib/lazy-chunk'
import { useAuthStore } from '@/store/authStore'
import { clearLocalAuthSecrets, restoreLocalAuthSecrets } from '@/lib/session-key'
import { apiGet } from '@/lib/http-client'
import { endSessionAuthKey } from '@/lib/session-sync-token'
import { CREDENTIALS_INCORRECT, SECURE_CONTEXT_REQUIRED, firstMissingSignInField, insecureContextBlocked, normalizeLoginId, signInErrorMessage, type SignInField } from '@/lib/login-errors'
import { createAuthFlightGuard } from '@/lib/auth-inflight'
import { readRememberedGateInfo, type BootRememberedGateInfo } from '@/lib/boot-session-restore'

import { BorderBeam } from '@/components/ui/border-beam'
import { TypingText } from '@/components/ui/typing-text'
import { useDocumentTitle } from '@/hooks/use-document-title'

interface LoginPageProps {
    initialMode?: 'login' | 'register'
}

const DashboardEntry = lazyChunk(() => import('@/components/common/DashboardEntry').then(m => ({ default: m.DashboardEntry })))
const ConfirmationDialog = lazyChunk(() => import('@/components/ui/confirmation-dialog').then(m => ({ default: m.ConfirmationDialog })))
const RegisterSuccessDialog = lazyChunk(() => import('@/components/login/RegisterSuccessDialog').then(m => ({ default: m.RegisterSuccessDialog })))
const loadDeviceSessionGuarded = guardedImport(() => import('@/lib/device-session'))
let deviceSessionPromise: Promise<typeof import('@/lib/device-session')> | null = null
const loadDeviceSession = () => {
    if (!deviceSessionPromise) {
        deviceSessionPromise = loadDeviceSessionGuarded().catch((err) => {
            deviceSessionPromise = null
            throw err
        })
    }
    return deviceSessionPromise
}
const deactivateLoadedDeviceAuth = async () => {
    if (!deviceSessionPromise) return
    try { (await deviceSessionPromise).deactivateDeviceAuth() } catch { /* not loaded */ }
}

// A failed login can restore its prior workspace while retaining the same generation.
const isSupersededAuthFailure = (e: unknown, attempt: number, latest: number, ownership?: SyncOwnership) =>
    attempt !== latest || (e as Error)?.name === 'SyncOwnershipLostError' ||
    (ownership?.current() === false && ownership.seq !== syncRuntime.pullSeq && ownership.seq !== syncRuntime.adoptedSeq)

export function LoginPage({ initialMode = 'login' }: LoginPageProps = {}) {
    useDocumentTitle('Login')
    const auth = useSyncAuth(s => s.auth)
    const isLocked = useAuthStore(s => s.isLocked)
    const unlock = useAuthStore(s => s.unlock)
    const { logoUrl } = useTheme()

    const [searchParams] = useSearchParams()
    const navigate = useNavigate()

    // Only the latest UI attempt may publish its outcome.
    const authAttemptSeq = useRef(0)
    // One synchronous in-flight guard shared by login and register: state-based
    // disabling renders async, so Enter/click re-entry (including after a mode
    // switch) must be rejected before any side effect can supersede the attempt.
    const [authFlight] = useState(createAuthFlightGuard)

    const [mode, setMode] = useState<'login' | 'register'>(initialMode)
    const [showPassword, setShowPassword] = useState(false)
    const [customHtml, setCustomHtml] = useState<string | null>(null)
    const [isUnlocking, setIsUnlocking] = useState(false)
    const [showSwitchConfirm, setShowSwitchConfirm] = useState(false)
    const [switchConfirmMounted, setSwitchConfirmMounted] = useState(false)
    const [showRegSuccess, setShowRegSuccess] = useState(false)
    const [registeredId, setRegisteredId] = useState('')
    const [hasCopied, setHasCopied] = useState(false)

    const [loginId, setLoginId] = useState(auth.id || '')
    const [loginPass, setLoginPass] = useState('')

    const [remember, setRemember] = useState(false)
    const [unlockFailures, setUnlockFailures] = useState(0)
    const [gateInfo, setGateInfo] = useState<BootRememberedGateInfo | null | undefined>(undefined)
    const [deviceBusy, setDeviceBusy] = useState(false)

    const knownDeviceLogin = !!(isLocked && auth.isAuthenticated && gateInfo && gateInfo.accountUUID === auth.id)

    const [regPass, setRegPass] = useState('')
    const [regPassConfirm, setRegPassConfirm] = useState('')
    const [isRegistering, setIsRegistering] = useState(false)

    const [loading, setLoading] = useState(false)
    const [loginError, setLoginError] = useState<string | null>(null)
    const [missingField, setMissingField] = useState<SignInField | null>(null)
    const [regError, setRegError] = useState<string | null>(null)
    const [registrationsClosed, setRegistrationsClosed] = useState(false)

    const passwordsMatch = regPass === regPassConfirm || !regPassConfirm
    const secureBlocked = insecureContextBlocked(window.isSecureContext, window.location.hostname)
    const normalizedLoginError = loginError?.toLowerCase() ?? ''
    const notFoundError = normalizedLoginError.includes('not found')
    const credentialsError = loginError === CREDENTIALS_INCORRECT
    const sessionRestoreError = loginError ? /database is locked|vault is locked|session expired|app is not initialized|encryption metadata|unlock (?:the )?app/i.test(loginError) : false
    const passwordError = loginError ? /password|decrypt/i.test(loginError) && !sessionRestoreError && !credentialsError : false

    const flagMissing = (field: SignInField) => {
        setMissingField(field)
        document.getElementById(field === 'uuid' ? 'login-uuid' : 'login-password')?.focus()
    }

    useEffect(() => {
        apiGet<{ customHtml?: string; registrationsClosed?: boolean }>('/config')
            .then(data => {
                if (data?.customHtml) setCustomHtml(data.customHtml)
                setRegistrationsClosed(Boolean(data?.registrationsClosed))
            })
            .catch(() => {})
    }, [])

    useEffect(() => {
        if (registrationsClosed && mode === 'register') {
            setMode('login')
        }
    }, [registrationsClosed, mode])

    useEffect(() => {
        const idParam = searchParams.get('id')
        if (idParam) {
            setLoginId(normalizeLoginId(idParam))
            setMode('login')
            toast({ title: "Account detected", description: "Enter your password to sign in." })
        }
    }, [searchParams])

    useEffect(() => {
        // Label Continue from a plain IndexedDB read in the boot chunk: no
        // device-session or sync-store download on the login critical path.
        // A first-time visitor simply finds no record. Once a record (or a
        // locked returning identity) is found, warm the device session in
        // the background so tapping Continue runs immediately.
        let cancelled = false
        readRememberedGateInfo(auth.name).then(info => {
            if (cancelled) return
            setGateInfo(info)
            if (info || (auth.isAuthenticated && isLocked)) {
                void loadDeviceSession().catch(() => {})
            }
        }).catch(() => {
            if (!cancelled) setGateInfo(null)
        })
        return () => { cancelled = true }
    }, [auth.isAuthenticated, isLocked, auth.name])

    const handleContinueWithDevice = async () => {
        if (secureBlocked) {
            toast({ variant: "destructive", title: "Secure connection required", description: SECURE_CONTEXT_REQUIRED })
            return
        }
        const flight = authFlight.tryEnter()
        if (!flight) return
        const attempt = ++authAttemptSeq.current
        setLoading(false)
        setIsUnlocking(false)
        setDeviceBusy(true)
        try {
            const { unlockWithDevice } = await loadDeviceSession()
            const result = await unlockWithDevice()
            if (attempt !== authAttemptSeq.current) return
            if (result.ok) {
                toast({ title: "Welcome back", description: "Signed in with your saved sign-in." })
            } else if (result.reason === 'prf-cancelled' || result.reason === 'unavailable') {
                toast({ title: result.reason === 'prf-cancelled' ? "Passkey unlock cancelled" : "Could not reach the server", description: result.message })
            } else {
                toast({ title: "Sign in to continue", description: result.message })
            }
        } catch {
            if (attempt !== authAttemptSeq.current) return
            toast({ variant: "destructive", title: "Sign-in failed", description: "Something went wrong. Use the sign-in form below." })
        } finally {
            authFlight.release(flight)
            if (attempt === authAttemptSeq.current) setDeviceBusy(false)
        }
    }

    const handleRegister = async () => {
        if (secureBlocked) { setRegError(SECURE_CONTEXT_REQUIRED); return }
        if (!regPass) {
            toast({ variant: "destructive", title: "Password required", description: "Choose a password." })
            return
        }

        if (regPass.length < 8) {
            toast({ variant: "destructive", title: "Password too short", description: "Use at least 8 characters so your session can be restored reliably." })
            return
        }

        if (regPass !== regPassConfirm) {
            toast({ variant: "destructive", title: "Passwords do not match", description: "Enter the same password twice." })
            return
        }

        const flight = authFlight.tryEnter()
        if (!flight) return
        setIsRegistering(true)
        setRegError(null)
        setHasCopied(false)
        void RegisterSuccessDialog.preload()
        try {
            const { useSyncStore } = await import('@/store/syncStore')
            await useSyncStore.getState().register(regPass)
            const newId = useSyncStore.getState().auth.id
            setRegisteredId(newId)
            setShowRegSuccess(true)
            void import('@/components/ui/confetti').then(({ fireConfetti }) => fireConfetti({ particleCount: 80, spread: 70, origin: { x: 0.5, y: 0.4 } })).catch(() => {})
        } catch (e) {
            const msg = e instanceof Error ? e.message : 'Registration failed. Please try again.'
            if (msg.includes('Registrations are closed')) {
                setRegError('Registrations are closed on this instance.')
            } else {
                setRegError(msg)
            }
        } finally {
            authFlight.release(flight)
            setIsRegistering(false)
        }
    }

    const maybeRememberDevice = () => {
        if (!remember) {
            void loadDeviceSession().then(({ requestSessionAuthKey }) => requestSessionAuthKey()).catch(() => {})
            return
        }
        void (async () => {
            try {
                const { enrollRememberedDevice, getRememberedGateInfo } = await loadDeviceSession()
                const enrolled = await enrollRememberedDevice()
                if (!enrolled) {
                    toast({ title: "Remembered sign-in unavailable", description: "This server does not support remembering this device yet. You are signed in as usual." })
                } else {
                    getRememberedGateInfo().then(info => setGateInfo(info)).catch(() => {})
                }
            } catch (e) {
                if (import.meta.env.DEV) console.error('[Auth] Remember-this-device enrollment failed:', e)
                toast({ title: "Remembered sign-in unavailable", description: "This device could not be remembered. You are signed in as usual." })
            }
        })()
    }

    const handleUnlock = async () => {
        if (secureBlocked) { setLoginError(SECURE_CONTEXT_REQUIRED); return }
        if (!loginPass) {
            flagMissing('password')
            return
        }

        // Guard first: re-entry must not deactivate, end the session key, or
        // bump the seq - that is what swallowed the first attempt's error.
        const flight = authFlight.tryEnter()
        if (!flight) return
        const attempt = ++authAttemptSeq.current
        let ownership = captureSyncOwnership()

        try {
            // Explicit password auth outranks the remembered layer: await deactivation first.
            await deactivateLoadedDeviceAuth()
            endSessionAuthKey()
            setLoading(false)
            setDeviceBusy(false)
            setIsUnlocking(true)
            setLoginError(null)
            const success = await unlock(loginPass)
            if (attempt !== authAttemptSeq.current || !ownership.current()) return
            if (!success) {
                setUnlockFailures(n => n + 1)
                setLoginError('Invalid password')
            } else {
                setUnlockFailures(0)
                if (auth.id) {
                    const { useSyncStore } = await import('@/store/syncStore')
                    useSyncStore.setState(s => ({ auth: { ...s.auth, password: loginPass, isAuthenticated: true } }))
                    // Local unlock restores IndexedDB only - deferred pull so the identity and avatar land like a normal login.
                    setTimeout(() => {
                        if (attempt === authAttemptSeq.current && ownership.current()) useSyncStore.getState().refreshFromCloud()
                    }, 1500)
                }
                void maybeRememberDevice()
                toast({ title: "Welcome back", description: "Signed in successfully." })
            }
        } catch (e) {
            if (isSupersededAuthFailure(e, attempt, authAttemptSeq.current, ownership)) return
            const msg = (e as Error).message

            if (msg.includes('not initialized')) {
                if (import.meta.env.DEV) console.log('[Auth] Local DB empty. Attempting Cloud Restore...')
                try {
                    const { useSyncStore } = await import('@/store/syncStore')
                    const pending = useSyncStore.getState().login(auth.id, loginPass, true)
                    ownership = captureSyncOwnership()
                    await pending
                    if (attempt !== authAttemptSeq.current || !ownership.current()) return
                    void maybeRememberDevice()
                    toast({ title: "Restored", description: "Session restored from cloud." })
                } catch (restoreErr) {
                    if (import.meta.env.DEV) console.error('[Auth] Cloud restore failed:', restoreErr)
                    if (isSupersededAuthFailure(restoreErr, attempt, authAttemptSeq.current, ownership)) return
                    setLoginError("This browser session could not be restored. Log in from your original browser to sync first.")
                }
            } else {
                setLoginError(msg)
                if (import.meta.env.DEV) console.error("Unlock error:", e)
            }
        } finally {
            authFlight.release(flight)
            if (attempt === authAttemptSeq.current) setIsUnlocking(false)
        }
    }

    const handleLogin = async () => {
        if (secureBlocked) { setLoginError(SECURE_CONTEXT_REQUIRED); return }
        const missing = firstMissingSignInField(loginId, loginPass)
        if (missing) {
            flagMissing(missing)
            return
        }

        // Guard first: re-entry must not deactivate, end the session key, or
        // bump the seq - that is what swallowed the first attempt's error.
        const flight = authFlight.tryEnter()
        if (!flight) return
        const attempt = ++authAttemptSeq.current
        let ownership = captureSyncOwnership()
        try {
            // Explicit password auth outranks the remembered layer: await deactivation first.
            await deactivateLoadedDeviceAuth()
            endSessionAuthKey()
            setIsUnlocking(false)
            setDeviceBusy(false)
            setLoading(true)
            setLoginError(null)
            const { useSyncStore } = await import('@/store/syncStore')
            const pending = useSyncStore.getState().login(normalizeLoginId(loginId), loginPass)
            ownership = captureSyncOwnership()
            await pending
            if (attempt !== authAttemptSeq.current || !ownership.current()) return
            if (!useSyncStore.getState().auth.isAuthenticated) return
            void maybeRememberDevice()
        } catch (e) {
            if (import.meta.env.DEV) console.error("Login error:", e)
            if (isSupersededAuthFailure(e, attempt, authAttemptSeq.current, ownership)) return
            setLoginError(signInErrorMessage((e as Error).message))
        } finally {
            authFlight.release(flight)
            if (attempt === authAttemptSeq.current) setLoading(false)
        }
    }

    const handleCloudRecoveryLogin = async () => {
        if (secureBlocked) { setLoginError(SECURE_CONTEXT_REQUIRED); return }
        const effectiveId = normalizeLoginId(loginId) || normalizeLoginId(auth.id)
        if (!effectiveId || !loginPass) {
            toast({ variant: "destructive", title: "Missing credentials", description: "Enter your UUID and password." })
            return
        }

        const flight = authFlight.tryEnter()
        if (!flight) return
        const attempt = ++authAttemptSeq.current
        let ownership = captureSyncOwnership()
        setIsUnlocking(false)
        setDeviceBusy(false)
        setLoading(true)
        setLoginError(null)
        const localAuthBackup = clearLocalAuthSecrets()
        try {
            const { useSyncStore } = await import('@/store/syncStore')
            const pending = useSyncStore.getState().login(effectiveId, loginPass, false, true)
            ownership = captureSyncOwnership()
            await pending
            if (attempt !== authAttemptSeq.current || !ownership.current()) return
            if (!useSyncStore.getState().auth.isAuthenticated) return
            void maybeRememberDevice()
            toast({ title: "Signed in", description: "This browser session was reset and your cloud data was restored." })
        } catch (e) {
            console.error("Cloud recovery login error:", e)
            if (isSupersededAuthFailure(e, attempt, authAttemptSeq.current, ownership)) return
            restoreLocalAuthSecrets(localAuthBackup)
            const msg = (e as Error).message
            if (msg.includes("Encryption metadata") || msg.includes("Encryption Mismatch")) {
                setLoginError("Could not decrypt your cloud data with this password. Make sure you are using the correct UUID and password from when you registered.")
            } else {
                setLoginError(msg)
            }
        } finally {
            authFlight.release(flight)
            if (attempt === authAttemptSeq.current) setLoading(false)
        }
    }

    return (
        <div className="min-h-screen flex items-center justify-center bg-background p-4 animate-in fade-in duration-500">
            <div className="max-w-md w-full space-y-5">
                {customHtml && (
                    <div
                        className="custom-html-container"
                        dangerouslySetInnerHTML={{ __html: customHtml }}
                    />
                )}

                <div className="text-center space-y-4">
                    <div className="flex justify-center">
                        <div className="flex h-20 w-20 items-center justify-center">
                            <BrandLogo logoUrl={logoUrl} className="h-20 w-20 text-foreground" />
                        </div>
                    </div>
                    <div className="space-y-1">
                        <h1 className="text-3xl font-bold tracking-tighter">AIOManager</h1>
                        <div className="text-sm text-muted-foreground">
                            <TypingText text="One manager to rule them all." delay={40} hideCursorOnComplete grow />
                        </div>
                    </div>
                </div>

                {secureBlocked && (
                    <div data-theme-tone="status" data-theme-part="panel" className="bg-destructive/10 border border-destructive/20 p-4 rounded-lg space-y-2 animate-in slide-in-from-top-2 duration-500">
                        <div className="flex items-center gap-2 text-sm text-destructive font-semibold">
                            <ShieldAlert className="h-5 w-5" />
                            <span>Secure connection required</span>
                        </div>
                        <p className="text-xs text-muted-foreground leading-relaxed">
                            AIOManager needs HTTPS for browser encryption and sync APIs. Use a reverse proxy or access it from <code>localhost</code>.
                        </p>
                        <div className="pt-1">
                            <a
                                href="https://github.com/Sonicx161/AIOManager#secure-context-https-required"
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-xs text-destructive/80 hover:text-destructive underline flex items-center gap-1"
                            >
                                Open setup guide
                            </a>
                        </div>
                    </div>
                )}

                <Tabs value={mode} onValueChange={(v) => { setMode(v as 'login' | 'register'); setShowPassword(false); }} className="w-full">
                    {!registrationsClosed && (
                        <TabsList className="mb-4 grid w-full grid-cols-2">
                            <TabsTrigger value="login" className="phone-target h-8 max-md:h-11">Login</TabsTrigger>
                            <TabsTrigger value="register" className="phone-target h-8 max-md:h-11">New Account</TabsTrigger>
                        </TabsList>
                    )}

                    <TabsContent value="register">
                        <Card className="relative overflow-hidden border border-border/60 bg-card shadow-sm">
                            <BorderBeam duration={14} />
                            <CardHeader>
                                <CardTitle className="text-lg font-bold tracking-tight">Create account</CardTitle>
                                <CardDescription>Generate a private UUID for your encrypted workspace.</CardDescription>
                            </CardHeader>
                            <CardContent className="space-y-4">
                                <div className="space-y-2">
                                    <Label className="text-xs font-medium text-muted-foreground uppercase">Account UUID</Label>
                                    <div data-theme-part="panel" className="p-3 bg-muted/20 rounded-lg border border-border/40 text-center">
                                        <p className="text-xs text-muted-foreground">
                                            A unique UUID will be generated automatically.
                                        </p>
                                    </div>
                                </div>
                                <div className="space-y-2">
                                    <Label className="text-xs font-medium text-muted-foreground uppercase">Password</Label>
                                    <div className="relative">
                                        <Lock className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                                        <Input
                                            type={showPassword ? "text" : "password"}
                                            placeholder="••••••••"
                                            className={`h-11 pl-10 pr-12 ${regPass && regPass.length < 8 ? 'border-destructive focus-visible:ring-destructive' : ''}`}
                                            autoComplete="new-password"
                                            value={regPass}
                                            onChange={(e) => setRegPass(e.target.value)}
                                        />
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="icon"
                                            className="absolute right-0 top-0 h-11 w-11 text-muted-foreground hover:text-foreground"
                                            onClick={() => setShowPassword(!showPassword)}
                                            aria-label={showPassword ? "Hide password" : "Show password"}
                                        >
                                            {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                                        </Button>
                                    </div>
                                    {regPass && regPass.length < 8 && (
                                        <p className="text-xs text-destructive mt-1">At least 8 characters required ({regPass.length}/8)</p>
                                    )}
                                </div>

                                <div className="space-y-2">
                                    <Label className="text-xs font-medium text-muted-foreground uppercase">Confirm password</Label>
                                    <div className="relative">
                                        <Lock className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                                        <Input
                                            type={showPassword ? "text" : "password"}
                                            placeholder="••••••••"
                                            className={`h-11 pl-10 pr-12 ${!passwordsMatch ? 'border-destructive focus-visible:ring-destructive' : ''}`}
                                            autoComplete="new-password"
                                            value={regPassConfirm}
                                            onChange={(e) => setRegPassConfirm(e.target.value)}
                                            onKeyDown={(e) => e.key === 'Enter' && handleRegister()}
                                        />
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="icon"
                                            className="absolute right-0 top-0 h-11 w-11 text-muted-foreground hover:text-foreground"
                                            onClick={() => setShowPassword(!showPassword)}
                                            aria-label={showPassword ? "Hide password" : "Show password"}
                                        >
                                            {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                                        </Button>
                                    </div>
                                    {!passwordsMatch && (
                                        <p className="text-xs text-destructive font-medium animate-in slide-in-from-top-1">
                                            Passwords do not match
                                        </p>
                                    )}
                                    <p className="text-xs text-muted-foreground pt-1">
                                        This password is the <strong>only key</strong> to your data. Do not lose it.
                                    </p>
                                </div>
                            </CardContent>
                            <CardFooter>
                                <Button className="w-full gap-2" size="xl" onClick={handleRegister} disabled={isRegistering || showRegSuccess || (regPass.length > 0 && regPass.length < 8) || !passwordsMatch || secureBlocked}>
                                    {isRegistering ? (
                                        <LoaderCircle className="h-4 w-4 animate-spin" />
                                    ) : (
                                        <Rocket className="h-4 w-4" />
                                    )}
                                    {isRegistering ? 'Creating account' : 'Create account'}
                                </Button>
                            </CardFooter>
                            {regError && (
                                <div className="px-6 pb-4">
                                    <p className="text-xs text-destructive font-medium animate-in slide-in-from-top-1">{regError}</p>
                                </div>
                            )}
                        </Card>
                    </TabsContent>

                    <TabsContent value="login">
                        <Card className="relative overflow-hidden border border-border/60 bg-card shadow-sm">
                            <BorderBeam duration={14} />
                            <CardHeader>
                                <CardTitle className="text-lg font-bold tracking-tight">Welcome Back</CardTitle>
                                <CardDescription className="text-foreground/80">
                                    {isLocked && auth.isAuthenticated
                                        ? 'Your session ended. Sign in again to continue.'
                                        : 'Enter your UUID and password to sign in.'}
                                </CardDescription>
                            </CardHeader>
                            <CardContent className="space-y-4">
                                <form id="login-form" onSubmit={(e) => { e.preventDefault(); if (isLocked && auth.isAuthenticated) { handleUnlock() } else { handleLogin() } }} className="space-y-4">
                                <div className="space-y-2">
                                    <Label className="text-xs font-medium text-foreground/80 uppercase" htmlFor="login-uuid">UUID</Label>
                                    <div className="relative">
                                        <Key className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                                        <Input
                                            id="login-uuid"
                                            name="username"
                                            autoComplete="username"
                                            placeholder="uuid-string..."
                                            className={`h-11 pl-10 font-mono text-sm ${notFoundError || credentialsError || missingField === 'uuid' ? 'border-destructive' : ''}`}
                                            value={loginId}
                                            onChange={(e) => { setLoginId(normalizeLoginId(e.target.value)); setLoginError(null); setMissingField(null); }}
                                            aria-invalid={notFoundError || credentialsError || missingField === 'uuid' || undefined}
                                            aria-describedby={missingField === 'uuid' ? 'login-uuid-missing' : undefined}
                                            disabled={isLocked && auth.isAuthenticated}
                                            autoFocus
                                        />
                                    </div>
                                    {notFoundError && (
                                        <p className="text-xs text-destructive font-medium animate-in slide-in-from-top-1">
                                            We couldn't find an account with this UUID. Make sure you copied the entire string correctly.
                                        </p>
                                    )}
                                    {missingField === 'uuid' && (
                                        <p id="login-uuid-missing" role="alert" className="text-xs text-destructive font-medium animate-in slide-in-from-top-1">
                                            Enter your UUID.
                                        </p>
                                    )}
                                </div>

                                <div className="space-y-2">
                                    <Label className="text-xs font-medium text-foreground/80 uppercase" htmlFor="login-password">Password</Label>
                                    <div className="relative">
                                        <Lock className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                                        <Input
                                            id="login-password"
                                            name="password"
                                            type={showPassword ? "text" : "password"}
                                            placeholder="••••••••"
                                            className={`h-11 pl-10 pr-12 ${passwordError || credentialsError || missingField === 'password' ? 'border-destructive' : ''}`}
                                            autoComplete="current-password"
                                            value={loginPass}
                                            onChange={(e) => { setLoginPass(e.target.value); setLoginError(null); setMissingField(null); }}
                                            aria-invalid={passwordError || credentialsError || missingField === 'password' || undefined}
                                            aria-describedby={missingField === 'password' ? 'login-password-missing' : credentialsError ? 'login-credentials-error' : undefined}
                                        />
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="icon"
                                            className="absolute right-0 top-0 h-11 w-11 text-muted-foreground hover:text-foreground"
                                            onClick={() => setShowPassword(!showPassword)}
                                            aria-label={showPassword ? "Hide password" : "Show password"}
                                        >
                                            {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                                        </Button>
                                    </div>
                                    {missingField === 'password' && (
                                        <p id="login-password-missing" role="alert" className="text-xs text-destructive font-medium animate-in slide-in-from-top-1">
                                            Enter your password.
                                        </p>
                                    )}
                                    {passwordError && (
                                        <p className="text-xs text-destructive font-medium animate-in slide-in-from-top-1">
                                            The password you entered is incorrect. Try again or check your Caps Lock.
                                        </p>
                                    )}
                                    {credentialsError && (
                                        <p id="login-credentials-error" className="text-xs text-destructive font-medium animate-in slide-in-from-top-1">
                                            {CREDENTIALS_INCORRECT}
                                        </p>
                                    )}
                                    {loginError && !notFoundError && !passwordError && !credentialsError && !sessionRestoreError && (
                                        <p className="text-xs text-destructive font-medium animate-in slide-in-from-top-1">
                                            {loginError}
                                        </p>
                                    )}
                                    {sessionRestoreError && (
                                        <div data-theme-tone="status" data-theme-part="panel" className="rounded-lg border border-warning/25 bg-warning/10 p-3 text-xs text-warning space-y-2 animate-in slide-in-from-top-1">
                                            <p className="font-medium">This browser session could not be restored.</p>
                                            <p className="text-warning/90">Sign in from cloud with this UUID/password to continue.</p>
                                            <Button
                                                type="button"
                                                variant="outline"
                                                size="sm"
                                                className="h-8 w-full border-warning/30 bg-background/60 text-warning hover:bg-warning/10"
                                                onClick={handleCloudRecoveryLogin}
                                                disabled={loading || isUnlocking || secureBlocked}
                                            >
                                                Sign in from cloud
                                            </Button>
                                        </div>
                                    )}
                                </div>

                                {knownDeviceLogin ? (
                                    <p className="pt-1 text-xs text-muted-foreground">This device is remembered</p>
                                ) : (
                                    <div className="space-y-1.5 pt-1">
                                        <div className="flex items-start gap-2">
                                            <Checkbox
                                                id="remember-device"
                                                className="mt-0.5"
                                                checked={remember}
                                                onCheckedChange={(checked) => setRemember(checked === true)}
                                            />
                                            <Label htmlFor="remember-device" className="text-sm font-normal leading-snug cursor-pointer">
                                                Remember this device
                                            </Label>
                                        </div>
                                        <p className="pl-6 text-xs text-muted-foreground">
                                            Stay signed in on this device until you sign out or this browser clears its data.
                                        </p>
                                    </div>
                                )}
                                </form>

                                {isLocked && auth.isAuthenticated && unlockFailures >= 2 && (
                                    <div data-theme-tone="status" data-theme-part="panel" className="rounded-xl border border-warning/30 bg-warning/10 p-3 space-y-2 animate-in slide-in-from-top-1">
                                        <p className="text-xs font-semibold text-warning">Still not working? This browser's saved session may be corrupted.</p>
                                        <p className="text-xs text-muted-foreground leading-relaxed">
                                            Sign in from cloud instead: it resets this browser's broken saved session and restores everything from your sync. Anything already synced is safe.
                                        </p>
                                        <Button
                                            type="button"
                                            variant="outline"
                                            size="sm"
                                            className="h-8 w-full text-xs border-warning/30 bg-background/60 text-warning hover:bg-warning/10"
                                            disabled={loading || isUnlocking || secureBlocked}
                                            onClick={handleCloudRecoveryLogin}
                                        >
                                            Sign in from cloud
                                        </Button>
                                    </div>
                                )}
                            </CardContent>
                            <CardFooter className="flex flex-col gap-3">
                                <Button
                                    type="submit"
                                    form="login-form"
                                    className="w-full gap-2"
                                    size="xl"
                                    variant="default"
                                    disabled={loading || isUnlocking || secureBlocked}
                                >
                                    {loading || isUnlocking ? (
                                        <LoaderCircle className="h-4 w-4 animate-spin" />
                                    ) : (
                                        <LogIn className="h-4 w-4" />
                                    )}
                                    {loading || isUnlocking ? 'Signing in' : 'Login'}
                                </Button>

                                {gateInfo && (
                                    <>
                                        <div className="flex w-full items-center gap-3">
                                            <div className="h-px flex-1 bg-border" />
                                            <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">or</span>
                                            <div className="h-px flex-1 bg-border" />
                                        </div>
                                        <div data-theme-part="panel" className="flex w-full items-center gap-3 rounded-xl border border-border/50 bg-muted/20 p-2.5">
                                            <div className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary/10">
                                            {auth.avatar ? (
                                                <img src={auth.avatar} alt="" className="h-full w-full object-cover" />
                                            ) : (
                                                <UserRound className="h-4 w-4 text-primary" />
                                            )}
                                        </div>
                                            <p className="min-w-0 flex-1 truncate text-sm font-medium leading-tight">Continue as {gateInfo.label || 'saved sign-in'}</p>
                                            <Button
                                                size="sm"
                                                variant="outline"
                                                className="shrink-0 gap-1.5"
                                                onClick={handleContinueWithDevice}
                                                disabled={deviceBusy || secureBlocked}
                                            >
                                                {deviceBusy ? (
                                                    <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                                                ) : (
                                                    <Fingerprint className="h-3.5 w-3.5" />
                                                )}
                                                {deviceBusy ? 'Signing in' : 'Continue'}
                                            </Button>
                                        </div>
                                    </>
                                )}

                                {isLocked && auth.isAuthenticated && (
                                    <Button
                                        variant="link"
                                        className="text-xs text-foreground/80"
                                        onClick={() => { ConfirmationDialog.preload(); setSwitchConfirmMounted(true); setShowSwitchConfirm(true) }}
                                    >
                                        Switch account
                                    </Button>
                                )}
                            </CardFooter>
                        </Card>
                    </TabsContent>
                </Tabs>

                {registrationsClosed && (
                    <p className="mt-4 text-center text-sm text-muted-foreground">Registrations are closed on this instance.</p>
                )}

                {switchConfirmMounted && (
                    <Suspense fallback={null}>
                        <ConfirmationDialog
                            open={showSwitchConfirm}
                            onOpenChange={setShowSwitchConfirm}
                            title="Switch account?"
                            description="Clear the local session and switch accounts?"
                            confirmText="Switch"
                            cancelText="Cancel"
                            isDestructive={true}
                            onConfirm={async () => {
                                const { useSyncStore } = await import('@/store/syncStore')
                                await useSyncStore.getState().logout()
                                window.location.reload()
                            }}
                        />
                    </Suspense>
                )}

                {showRegSuccess && (
                    <Suspense fallback={null}>
                        <RegisterSuccessDialog
                            registeredId={registeredId}
                            hasCopied={hasCopied}
                            onCopied={() => setHasCopied(true)}
                            onEnter={() => navigate('/')}
                            onClose={() => setShowRegSuccess(false)}
                        />
                    </Suspense>
                )}

                <div className="mt-4 flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
                    <Suspense fallback={null}>
                        <DashboardEntry />
                    </Suspense>
                    <Link
                        to="/kronorium"
                        className="text-xs text-muted-foreground hover:text-primary transition-colors"
                    >
                        Read the Kronorium →
                    </Link>
                </div>

                <p className="text-center text-xs text-muted-foreground font-mono">
                    v{__BUILD_VERSION__}
                </p>
            </div>
        </div>
    )
}
