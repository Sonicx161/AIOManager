import { useCallback, useEffect, useRef, useState } from 'react'
import { PauseCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { apiFetch } from '@/lib/http-client'
import { getSyncAuthHeaders } from '@/lib/sync-auth'
import { useAuthStore } from '@/store/authStore'
import { useSyncStore } from '@/store/syncStore'

type Status = { paused: false, pauseId: null } | { paused: true, pauseId: string }

export function AutopilotSafety() {
    const auth = useSyncStore(s => s.auth)
    const serverUrl = useSyncStore(s => s.serverUrl)
    const locked = useAuthStore(s => s.isLocked)
    const [status, setStatus] = useState<Status | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState(false)
    const [confirm, setConfirm] = useState(false)
    const sequence = useRef(0)

    const invalidate = useCallback(() => { sequence.current++ }, [])
    const check = useCallback(async (action?: 'pause' | 'resume', pauseId?: string) => {
        const id = ++sequence.current
        const current = () => {
            const state = useSyncStore.getState()
            return id === sequence.current && !useAuthStore.getState().isLocked &&
                state.auth === auth && state.serverUrl === serverUrl && auth.isAuthenticated
        }
        setConfirm(false)
        setError(false)
        setStatus(null)
        if (!current()) return
        setBusy(true)
        try {
            const authHeaders = await getSyncAuthHeaders()
            if (!current()) return
            if (authHeaders['x-sync-user'] !== auth.id || !authHeaders['x-sync-password']) throw new Error()
            const { ok, data } = await apiFetch<Status>('/autopilot/safety', {
                authHeaders, baseUrl: serverUrl,
                ...(action && { method: 'POST', body: { action, pauseId } }),
            })
            if (!current()) return
            if (!ok || !data || typeof data.paused !== 'boolean' ||
                (data.paused ? !data.pauseId || typeof data.pauseId !== 'string' : data.pauseId !== null) ||
                (action && data.paused !== (action === 'pause'))) throw new Error()
            setStatus(data)
        } catch {
            if (current()) setError(true)
        } finally {
            if (current()) setBusy(false)
        }
    }, [auth, serverUrl])

    useEffect(() => {
        if (!locked && auth.isAuthenticated) void check()
        return invalidate
    }, [check, invalidate, locked, auth.isAuthenticated])

    if (locked || !auth.isAuthenticated) return null
    const host = (() => {
        try { return new URL(serverUrl || '/', window.location.href).host }
        catch { return 'this server' }
    })()
    return (
        <section className="mb-4 space-y-3 rounded-2xl border border-border/50 bg-card p-4" aria-label="Autopilot controls">
            <div className="flex items-center gap-2">
                <PauseCircle className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden />
                <h3 className="text-sm font-semibold">Autopilot</h3>
                <span className="break-all text-xs text-muted-foreground">{host}</span>
            </div>
            <p role="status" className="text-sm">
                {error ? 'Could not confirm the server status. Check again before assuming Autopilot stopped.'
                    : !status ? 'Checking with the server…'
                    : status.paused ? 'Paused for all accounts in this workspace. Your rules and logins are saved.'
                    : 'Pause automatic addon changes for all accounts in this workspace. Your rules and logins stay saved.'}
            </p>
            <p className="text-xs text-muted-foreground">
                This only affects Autopilot on this server. Requests already sent may finish. Manual edits still work.
            </p>
            {confirm && <p className="text-sm">Resume automatic changes for enabled rules? Individually paused rules will stay off.</p>}
            <div className="flex flex-wrap gap-2">
                {status?.paused ? confirm ? <>
                    <Button size="sm" disabled={busy} onClick={() => void check('resume', status.pauseId)}>Confirm resume</Button>
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirm(false)}>Cancel</Button>
                </> : <Button size="sm" onClick={() => setConfirm(true)}>Resume Autopilot</Button>
                    : <Button size="sm" disabled={busy} onClick={() => void check('pause')}>Stop Autopilot</Button>}
                {!confirm && <Button variant="outline" size="sm" disabled={busy} onClick={() => void check()}>Check status</Button>}
            </div>
            <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer font-medium">Still seeing changes after switching servers?</summary>
                <p className="mt-2">Open the old AIOManager server and pause Autopilot there too. If you no longer have access, review signed-in devices in Stremio or Nuvio. Ending a shared session can sign out other apps. Nuvio may keep accepting requests until an existing access token expires.</p>
            </details>
        </section>
    )
}
