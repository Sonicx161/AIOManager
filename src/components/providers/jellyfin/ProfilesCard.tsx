import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Pencil, Users } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SectionCard, WorkspaceError, WorkspaceLoading, WorkspaceNotice } from '../workspace'
import { alignProfilesForReadback, assertProfilesKept } from '@/lib/aiostreams-profiles'
import { fetchAIOStreamsUser, sanitizeAIOStreamsConfigForUpdate, updateAIOStreamsUser } from '@/lib/aiostreams-utils'
import { planAIOStreamsProfileEdit, profileDraft, profileEditorOpen, summarizeAIOStreamsProfiles, workspaceCapabilities, type ProfileEditorDraft } from '@/lib/jellyfin/workspace-control'
import { invalidateAIOStreamsConfig, useAIOStreamsConfig } from './use-aiostreams-config'
import type { JellyfinWorkspace } from './use-workspace'

export function ProfilesCard({ workspace }: { workspace: JellyfinWorkspace }) {
    const { connection, client, secret, facade, product } = workspace
    const queryClient = useQueryClient()
    const caps = workspaceCapabilities(product, { jellyfinToken: !!secret, configPassword: !!facade?.configPassword, admin: workspace.isAdmin })
    const users = useQuery({
        queryKey: ['jellyfin-workspace-users', connection.id, secret?.userId ?? ''],
        enabled: !!client && !!secret,
        staleTime: 60_000,
        queryFn: ({ signal }) => client!.listUsers(secret!.accessToken, signal),
    })
    const config = useAIOStreamsConfig(facade, { select: summarizeAIOStreamsProfiles })
    // null = no editor open. '' is a real profile id (the owner), so it cannot be the sentinel.
    const [editing, setEditing] = useState<string | null>(null)
    const [draft, setDraft] = useState<ProfileEditorDraft>({ name: '', avatar: '', pin: '', hidden: false, history: 'own' })
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [brokenAvatars, setBrokenAvatars] = useState<ReadonlySet<string>>(new Set())

    const roster = config.data ?? []
    const startEdit = (id: string, row: { name: string; avatar?: string; hidden: boolean; history?: 'own' | 'shared' }) => {
        setEditing(id)
        setError('')
        setDraft(profileDraft(row))
    }
    const save = async () => {
        if (!facade?.configPassword || editing === null || busy) return
        setBusy(true); setError('')
        try {
            const before = (await fetchAIOStreamsUser(facade.serverBaseUrl, facade.uuid, facade.configPassword, { raw: true })).userData
            const after = planAIOStreamsProfileEdit(before, editing, {
                name: draft.name,
                avatar: draft.avatar,
                hidden: draft.hidden,
                history: draft.history,
                ...(draft.pin.trim() ? { pin: draft.pin.trim() } : {}),
            })
            assertProfilesKept(before, after, [editing])
            await updateAIOStreamsUser(facade.serverBaseUrl, facade.uuid, facade.configPassword, sanitizeAIOStreamsConfigForUpdate(after))
            const readback = (await fetchAIOStreamsUser(facade.serverBaseUrl, facade.uuid, facade.configPassword, { raw: true })).userData
            const aligned = alignProfilesForReadback(after, readback)
            assertProfilesKept(aligned.planned, aligned.readback, [editing])
            setEditing(null)
            await invalidateAIOStreamsConfig(queryClient)
            await queryClient.invalidateQueries({ queryKey: ['jellyfin-workspace-users'] })
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not save this profile.')
        } finally {
            setBusy(false)
        }
    }

    return <SectionCard
        title="People & profiles"
        description="Who can sign in to this server, from the server's own roster."
        action={<Users className="h-4 w-4 text-muted-foreground" />}
    >
        {!secret || !client
            ? <WorkspaceNotice tone="muted" title="Sign-in required">Connect to this server to read its people.</WorkspaceNotice>
            : users.isLoading || config.isLoading
                ? <WorkspaceLoading compact label="Reading profiles…" />
                : <>
                    {config.data
                        ? <ul className="divide-y divide-border/30">
                            {roster.map(row => <li key={row.id || 'owner'} className="space-y-2 py-2.5 first:pt-0 last:pb-0">
                                <div className="flex min-w-0 items-center gap-3">
                                    {row.avatar && !brokenAvatars.has(row.id || 'owner')
                                        ? <img src={row.avatar} alt="" className="h-8 w-8 shrink-0 rounded-full object-cover" referrerPolicy="no-referrer" onError={() => setBrokenAvatars(prev => new Set(prev).add(row.id || 'owner'))} />
                                        : <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold">{(row.name || '?').slice(0, 1).toUpperCase()}</span>}
                                    <div className="min-w-0 flex-1">
                                        <p className="truncate text-xs font-semibold" title={row.name}>{row.name}{row.owner ? ' · owner' : ''}</p>
                                        <p className="truncate text-xs text-muted-foreground">{[row.locked ? 'PIN lock' : 'No PIN', row.hidden ? 'Hidden' : '', row.history ? `${row.history} history` : ''].filter(Boolean).join(' · ')}</p>
                                    </div>
                                    {caps.profileEdit && <Button variant="outline" size="sm" className="phone-target h-8 shrink-0 gap-1.5 text-xs" onClick={() => startEdit(row.id, row)}>
                                        <Pencil className="h-3.5 w-3.5" />Edit
                                    </Button>}
                                </div>
                                {profileEditorOpen(editing, row.id) && <div className="space-y-2 rounded-xl border border-border/40 bg-muted/20 p-3">
                                    <div className="grid gap-2 sm:grid-cols-2">
                                        <div className="space-y-1"><Label htmlFor={`profile-name-${row.id || 'owner'}`}>Name</Label><Input id={`profile-name-${row.id || 'owner'}`} autoFocus className="h-9 text-xs" maxLength={32} onKeyDown={event => { if (event.key === 'Escape') setEditing(null) }} value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></div>
                                        <div className="space-y-1"><Label htmlFor={`profile-avatar-${row.id || 'owner'}`}>Avatar URL</Label><Input id={`profile-avatar-${row.id || 'owner'}`} className="h-9 text-xs" placeholder="https://…" value={draft.avatar} onChange={event => setDraft({ ...draft, avatar: event.target.value })} /></div>
                                        <div className="space-y-1"><Label htmlFor={`profile-pin-${row.id || 'owner'}`}>New PIN</Label><Input id={`profile-pin-${row.id || 'owner'}`} className="h-9 text-xs" inputMode="numeric" maxLength={12} placeholder={row.locked ? 'Keep current PIN' : 'Optional'} value={draft.pin} onChange={event => setDraft({ ...draft, pin: event.target.value.replace(/\D/g, '') })} /></div>
                                        <div className="space-y-1"><Label>Watch history</Label><Select value={draft.history} onValueChange={value => setDraft({ ...draft, history: value as 'own' | 'shared' })}><SelectTrigger className="h-9 text-xs"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="own">Own history</SelectItem><SelectItem value="shared">Shared history</SelectItem></SelectContent></Select></div>
                                    </div>
                                    <label className="flex items-center gap-2 text-xs"><Checkbox id={`profile-hidden-${row.id || 'owner'}`} checked={draft.hidden} onCheckedChange={checked => setDraft({ ...draft, hidden: checked === true })} />Hidden from the sign-in picker</label>
                                    <div className="flex gap-2">
                                        <Button size="sm" className="phone-target h-8 text-xs" disabled={busy} onClick={() => void save()}>{busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}Save profile</Button>
                                        <Button size="sm" variant="ghost" className="phone-target h-8 text-xs" disabled={busy} onClick={() => setEditing(null)}>Cancel</Button>
                                    </div>
                                </div>}
                            </li>)}
                        </ul>
                        : users.data && users.data.length > 0
                            ? <ul className="divide-y divide-border/30">{users.data.map(user => <li key={user.Id} className="flex items-center gap-3 py-2.5 first:pt-0 last:pb-0">
                                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold">{(user.Name || '?').slice(0, 1).toUpperCase()}</span>
                                <div className="min-w-0 flex-1"><p className="truncate text-xs font-semibold">{user.Name || 'Unnamed profile'}</p><p className="truncate text-xs text-muted-foreground">{user.HasPassword ? 'Password set' : 'No password'}</p></div>
                            </li>)}</ul>
                            : <p className="text-xs text-muted-foreground">This server did not list any people.</p>}
                    {product === 'aiostreams' && !facade?.configPassword && <p className="text-xs text-muted-foreground">{facade ? 'Read-only roster. Save the AIOStreams configuration password in your Vault to edit profiles here.' : 'Read-only roster. No matching AIOStreams addon or Vault entry was found for this host, so profiles cannot be edited here. Install this server’s AIOStreams addon or save its config password in your Vault.'}</p>}
                    {product === 'aiometadata' && <p className="text-xs text-muted-foreground">Read-only roster. Edit household people in AIOMetadata.</p>}
                    {product === 'jellyfin' && !workspace.isAdmin && <p className="text-xs text-muted-foreground">Read-only roster. Editing other people needs a Jellyfin administrator.</p>}
                    {error && <WorkspaceError message={error} />}
                    {config.isError && <p className="text-xs text-muted-foreground">The AIOStreams configuration could not be read with the saved password; the roster above comes from the Jellyfin API.</p>}
                </>}
    </SectionCard>
}
