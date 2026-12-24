import { useState } from 'react'
import { Check, Loader2, Tv } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SectionCard, WorkspaceError, WorkspaceNotice } from '../workspace'
import { approveAIOStreamsQuickConnect, fetchAIOStreamsQuickConnectPending } from '@/lib/aiostreams-utils'
import { quickConnectCodeProblem, quickConnectOutcome, quickConnectOutcomeProblem, summarizeAIOStreamsProfiles, workspaceCapabilities } from '@/lib/jellyfin/workspace-control'
import { useAIOStreamsConfig } from './use-aiostreams-config'
import type { JellyfinWorkspace } from './use-workspace'

export function QuickConnectCard({ workspace }: { workspace: JellyfinWorkspace }) {
    const [code, setCode] = useState('')
    const [profileId, setProfileId] = useState('')
    const [pin, setPin] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [done, setDone] = useState('')
    const [device, setDevice] = useState<{ name?: string; app?: string; version?: string } | null>(null)
    const { product, client, secret, facade } = workspace
    const caps = workspaceCapabilities(product, { jellyfinToken: !!secret, configPassword: !!facade?.configPassword, admin: workspace.isAdmin })
    const codeProblem = quickConnectCodeProblem(code)

    const profilesQuery = useAIOStreamsConfig(facade, {
        enabled: caps.quickConnectProfileChoice,
        select: summarizeAIOStreamsProfiles,
    })

    const approve = async () => {
        if (!client || !secret || codeProblem || busy) return
        setBusy(true); setError(''); setDone(''); setDevice(null)
        try {
            if (profileId && facade?.configPassword) {
                const approval = await approveAIOStreamsQuickConnect(facade.serverBaseUrl, facade.uuid, facade.configPassword, {
                    code: code.trim(),
                    ...(profileId ? { profile: profileId } : {}),
                    ...(pin.trim() ? { pin: pin.trim() } : {}),
                })
                if (!approval.approved) throw new Error('AIOStreams did not confirm that the code was approved.')
            } else {
                // Jellyfin, AIOStreams and AIOMetadata answer 200 with JSON true on
                // success. An empty 204 or false is a no-op, never an approval.
                const confirmed = await client.authorizeQuickConnect(secret.accessToken, code.trim())
                const problem = quickConnectOutcomeProblem(product, quickConnectOutcome(confirmed))
                if (problem) throw new Error(problem)
            }
            setDone('Approved. The device can finish signing in.')
            setCode(''); setPin('')
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not approve that code.')
        } finally {
            setBusy(false)
        }
    }

    const lookUp = async () => {
        if (!facade?.configPassword || codeProblem) return
        setBusy(true); setError(''); setDevice(null)
        try {
            const pending = await fetchAIOStreamsQuickConnectPending(facade.serverBaseUrl, facade.uuid, facade.configPassword, code.trim())
            setDevice(pending.device ?? null)
            if (!pending.device) setError('No device is waiting on that code.')
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not look up that code.')
        } finally {
            setBusy(false)
        }
    }

    return <SectionCard
        title="Quick Connect"
        description={caps.quickConnectApprove ? 'Approve the six-digit code shown on a TV or phone.' : 'Sign in to this connection to approve Quick Connect codes.'}
        action={<Tv className="h-4 w-4 text-muted-foreground" />}
    >
        {!caps.quickConnectApprove
            ? <WorkspaceNotice tone="muted" title="Sign-in required">Quick Connect needs the saved Jellyfin token.</WorkspaceNotice>
            : <>
                <div className="flex flex-wrap items-end gap-2">
                    <div className="min-w-0 flex-1 space-y-1.5">
                        <Label htmlFor="jellyfin-quick-connect-code">Code</Label>
                        <Input
                            id="jellyfin-quick-connect-code"
                            inputMode="numeric"
                            autoComplete="one-time-code"
                            placeholder="123456"
                            maxLength={6}
                            value={code}
                            onChange={event => { setCode(event.target.value.replace(/\D/g, '').slice(0, 6)); setDone(''); setDevice(null) }}
                        />
                    </div>
                    <Button className="h-11 sm:h-9" disabled={busy || !!codeProblem} onClick={() => void approve()}>
                        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                        Approve
                    </Button>
                </div>
                {code && codeProblem && <p className="text-xs text-muted-foreground">{codeProblem}</p>}
                {caps.quickConnectProfileChoice && <div className="space-y-2 rounded-xl border border-border/40 bg-muted/20 p-3">
                    <p className="text-xs font-medium">Approve as a profile</p>
                    <div className="flex flex-wrap gap-2">
                        <Select value={profileId || '@self'} onValueChange={value => setProfileId(value === '@self' || value === '@owner' ? '' : value)}>
                            <SelectTrigger className="h-9 min-w-40 flex-1 text-xs"><SelectValue placeholder="Signed-in profile" /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value="@self">Signed-in profile</SelectItem>
                                {(profilesQuery.data ?? []).map(profile => <SelectItem key={profile.id || '@owner'} value={profile.id || '@owner'}>{profile.name}{profile.locked ? ' · PIN' : ''}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        <Input className="h-9 w-24 text-xs" placeholder="PIN" inputMode="numeric" maxLength={12} value={pin} onChange={event => setPin(event.target.value.replace(/\D/g, ''))} aria-label="Profile PIN" />
                        <Button variant="outline" className="h-9 text-xs" disabled={busy || !!codeProblem} onClick={() => void lookUp()}>Look up device</Button>
                    </div>
                    {device && <p className="text-xs text-muted-foreground">{device.app || 'Device'}{device.name ? ` on ${device.name}` : ''}{device.version ? ` · ${device.version}` : ''}</p>}
                    <p className="text-xs text-muted-foreground">Uses the AIOStreams config password saved in your vault. A PIN is only needed for locked profiles.</p>
                </div>}
                {done && <p className="text-xs font-medium text-success">{done}</p>}
                {error && <WorkspaceError message={error} />}
            </>}
    </SectionCard>
}
