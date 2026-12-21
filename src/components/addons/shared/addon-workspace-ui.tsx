import type { ReactNode, RefObject } from 'react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'
import { AlertTriangle, ExternalLink, Eye, EyeOff, Loader2, Lock, Shield } from 'lucide-react'

interface AddonCredentialsGateProps {
    description: string
    passwordLabel: string
    passwordPlaceholder: string
    openLabel: string
    password: string
    setPassword: (value: string) => void
    showPassword: boolean
    setShowPassword: (value: boolean) => void
    rememberPassword: boolean
    setRememberPassword: (value: boolean) => void
    loading: boolean
    error: string
    passwordRef: RefObject<HTMLInputElement | null>
    onConnect: () => void
    configureUrl: string | null
    /** Addon-specific extra credential field, rendered after the password. */
    addonPasswordField?: ReactNode
}

/** Shared config-password gate; addon-specific copy and extra fields come from the caller. */
export function AddonCredentialsGate({
    description,
    passwordLabel,
    passwordPlaceholder,
    openLabel,
    password,
    setPassword,
    showPassword,
    setShowPassword,
    rememberPassword,
    setRememberPassword,
    loading,
    error,
    passwordRef,
    onConnect,
    configureUrl,
    addonPasswordField,
}: AddonCredentialsGateProps) {
    return (
        <div className="max-w-md mx-auto my-12">
            <Card className="border border-border/40 shadow-sm bg-card relative overflow-hidden">
                <CardHeader className="text-center relative z-10">
                    <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-2xl bg-muted/35 text-muted-foreground ring-1 ring-border/40">
                        <Lock className="w-5 h-5" />
                    </div>
                    <CardTitle className="text-xl">Authentication Required</CardTitle>
                    <CardDescription>{description}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4 relative z-10">
                    <div className="space-y-2">
                        <Label htmlFor="password" className="text-xs font-medium text-muted-foreground uppercase">{passwordLabel}</Label>
                        <div className="relative">
                            <Shield className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                            <Input
                                id="password"
                                ref={passwordRef}
                                type={showPassword ? 'text' : 'password'}
                                placeholder={passwordPlaceholder}
                                value={password}
                                onChange={e => setPassword(e.target.value)}
                                onKeyDown={e => e.key === 'Enter' && onConnect()}
                                disabled={loading}
                                className="pl-9 pr-10 h-11"
                            />
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                tabIndex={-1}
                                className="absolute right-0 top-0 h-full px-3 text-muted-foreground hover:text-foreground"
                                onClick={() => setShowPassword(!showPassword)}
                                aria-label={showPassword ? 'Hide password' : 'Show password'}
                            >
                                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                            </Button>
                        </div>
                    </div>
                    {addonPasswordField}
                    <div className="flex items-center gap-2">
                        <Checkbox id="remember" checked={rememberPassword} onCheckedChange={c => setRememberPassword(!!c)} />
                        <Label htmlFor="remember" className="text-sm font-normal cursor-pointer">Remember password locally</Label>
                    </div>
                    {error && (
                        <div data-theme-tone="status" data-theme-part="panel" className="flex items-center gap-2 text-destructive text-sm bg-destructive/10 p-3 rounded-lg border border-destructive/20" role="alert">
                            <AlertTriangle className="w-4 h-4 shrink-0" />
                            <p>{error}</p>
                        </div>
                    )}
                </CardContent>
                <CardFooter className="relative z-10 flex flex-col gap-2">
                    <Button onClick={onConnect} disabled={loading || !password.trim()} className="w-full shine-sweep gap-2" size="xl">
                        {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                        {loading ? 'Connecting...' : 'Connect'}
                    </Button>
                    {configureUrl && (
                        <Button variant="outline" size="lg" className="w-full gap-2" asChild>
                            <a href={configureUrl} target="_blank" rel="noopener noreferrer">
                                <ExternalLink className="w-4 h-4" /> {openLabel}
                            </a>
                        </Button>
                    )}
                </CardFooter>
            </Card>
        </div>
    )
}

/** Summary tile shared by the sync preview and receipt cards. */
export function SyncResultStat({
    label,
    value,
    tone,
}: {
    label: string
    value: number
    tone: 'warning' | 'success' | 'destructive'
}) {
    const toneClass = tone === 'warning'
        ? 'border-warning/20 bg-warning/5 text-warning'
        : tone === 'success'
            ? 'border-success/20 bg-success/5 text-success'
            : 'border-destructive/20 bg-destructive/5 text-destructive'

    return (
        <div data-theme-part="panel" className={cn('rounded-xl border px-3 py-2 text-center', toneClass)}>
            <p className="text-sm font-semibold">{value}</p>
            <p className="text-xs uppercase tracking-wide opacity-75">{label}</p>
        </div>
    )
}
