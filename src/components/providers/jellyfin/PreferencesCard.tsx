import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Loader2, Settings2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SectionCard, SectionRow, SectionRows, WorkspaceError, WorkspaceLoading, WorkspaceNotice } from '../workspace'
import { maskIds } from '@/lib/mask-ids'
import { everyonePreferenceTarget, preferenceScope, preferenceWriteMismatches, workspaceCapabilities } from '@/lib/jellyfin/workspace-control'
import type { JellyfinWorkspace } from './use-workspace'

const SUBTITLE_MODES = ['Default', 'Always', 'OnlyForced', 'Smart', 'None']

/** The user-configuration fields this card writes and therefore must read back. */
const PREFERENCE_FIELDS = [
    'AudioLanguagePreference',
    'SubtitleLanguagePreference',
    'SubtitleMode',
    'RememberAudioSelections',
    'RememberSubtitleSelections',
    'EnableNextEpisodeAutoPlay',
] as const

interface SettingsDraft {
    audio: string
    subtitle: string
    subtitleMode: string
    rememberAudio: boolean
    rememberSubtitle: boolean
    autoplay: boolean
}

function draftFrom(config: Record<string, unknown>): SettingsDraft {
    return {
        audio: typeof config.AudioLanguagePreference === 'string' ? config.AudioLanguagePreference : '',
        subtitle: typeof config.SubtitleLanguagePreference === 'string' ? config.SubtitleLanguagePreference : '',
        subtitleMode: typeof config.SubtitleMode === 'string' ? config.SubtitleMode : 'Default',
        rememberAudio: config.RememberAudioSelections === true,
        rememberSubtitle: config.RememberSubtitleSelections === true,
        autoplay: config.EnableNextEpisodeAutoPlay === true,
    }
}

export function PreferencesCard({ workspace }: { workspace: JellyfinWorkspace }) {
    const { connection, client, secret, product, facade } = workspace
    const caps = workspaceCapabilities(product, { jellyfinToken: !!secret, configPassword: !!facade?.configPassword, admin: workspace.isAdmin })
    const [everyone, setEveryone] = useState(false)
    const [draft, setDraft] = useState<SettingsDraft | null>(null)
    const [displayDraft, setDisplayDraft] = useState<Record<string, string>>({})
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [saved, setSaved] = useState('')
    // `*` is only a real target when AIOStreams reports its hashed id and this
    // signed-in profile is the owner who may write it.
    const everyoneTarget = everyonePreferenceTarget(workspace.user)
    const canEveryone = caps.everyoneDefaults && everyoneTarget?.owner === true
    const shareEveryone = everyone && canEveryone
    const scope = preferenceScope(product, secret?.userId ?? '', shareEveryone, everyoneTarget?.id)

    const managed = product === 'aiometadata'
    const config = useQuery({
        queryKey: ['jellyfin-workspace-configuration', connection.id, scope.userId, secret?.accessToken ?? ''],
        // AIOMetadata 404s Configuration; never fire that guaranteed-404 call there.
        enabled: !!client && !!secret && caps.preferencesRead && !managed,
        queryFn: ({ signal }) => client!.readUserConfiguration(secret!.accessToken, scope.userId, signal),
    })
    const display = useQuery({
        queryKey: ['jellyfin-workspace-display', connection.id, scope.userId, secret?.accessToken ?? ''],
        enabled: !!client && !!secret,
        queryFn: ({ signal }) => client!.readDisplayPreferences(secret!.accessToken, scope.userId, 'jellyfin-web', signal),
    })

    useEffect(() => { setDraft(config.data ? draftFrom(config.data) : null) }, [config.data])
    useEffect(() => {
        const prefs = display.data?.CustomPrefs
        setDisplayDraft(prefs && typeof prefs === 'object' && !Array.isArray(prefs)
            ? Object.fromEntries(Object.entries(prefs as Record<string, unknown>).map(([key, value]) => [key, String(value)]))
            : {})
    }, [display.data])

    const save = async () => {
        if (!client || !secret || !draft || busy) return
        setBusy(true); setError(''); setSaved('')
        try {
            const current = config.data ?? {}
            const writtenConfig: Record<string, unknown> = {
                ...current,
                AudioLanguagePreference: draft.audio,
                SubtitleLanguagePreference: draft.subtitle,
                SubtitleMode: draft.subtitleMode,
                RememberAudioSelections: draft.rememberAudio,
                RememberSubtitleSelections: draft.rememberSubtitle,
                EnableNextEpisodeAutoPlay: draft.autoplay,
            }
            await client.writeUserConfiguration(secret.accessToken, scope.userId, writtenConfig)
            let writtenPrefs: Record<string, unknown> | null = null
            if (display.data) {
                const currentPrefs = display.data.CustomPrefs && typeof display.data.CustomPrefs === 'object' && !Array.isArray(display.data.CustomPrefs)
                    ? display.data.CustomPrefs as Record<string, unknown>
                    : {}
                writtenPrefs = { ...currentPrefs, ...displayDraft }
                await client.writeDisplayPreferences(secret.accessToken, scope.userId, 'jellyfin-web', {
                    ...display.data,
                    CustomPrefs: writtenPrefs,
                })
            }
            // A facade can answer 204 without storing anything: read back and
            // compare the fields we changed before claiming success.
            const configAfter = (await config.refetch()).data ?? {}
            const configMismatches = preferenceWriteMismatches(writtenConfig, configAfter, PREFERENCE_FIELDS)
            let displayMismatches: string[] = []
            if (writtenPrefs) {
                const displayAfter = (await display.refetch()).data
                const readbackPrefs = displayAfter?.CustomPrefs && typeof displayAfter.CustomPrefs === 'object' && !Array.isArray(displayAfter.CustomPrefs)
                    ? displayAfter.CustomPrefs as Record<string, unknown>
                    : {}
                displayMismatches = preferenceWriteMismatches(writtenPrefs, readbackPrefs, Object.keys(displayDraft))
            }
            const mismatches = [...configMismatches, ...displayMismatches]
            if (mismatches.length > 0) {
                setError(`The server did not keep ${mismatches.join(', ')}. It may ignore these settings for this profile; nothing was reported as saved.`)
                return
            }
            setSaved('Saved. Apps pick this up on their next sign-in or refresh.')
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not save these settings.')
        } finally {
            setBusy(false)
        }
    }

    const displayKeys = Object.keys(displayDraft).slice(0, 8)
    return <SectionCard
        title="App settings"
        description="Audio, subtitle and display defaults for one profile, or everyone on AIOStreams."
        action={<Settings2 className="h-4 w-4 text-muted-foreground" />}
    >
        {!secret || !client
            ? <WorkspaceNotice tone="muted" title="Sign-in required">Connect to this server to read app settings.</WorkspaceNotice>
            : managed
                ? <>
                    <WorkspaceNotice tone="muted" title="Managed in AIOMetadata">App settings for this profile are managed in AIOMetadata, not here. Display preferences below are read-only.</WorkspaceNotice>
                    {display.isPending
                        ? <WorkspaceLoading compact label="Reading display preferences…" />
                        : displayKeys.length > 0
                            ? <div className="space-y-2">
                                <p className="text-xs font-medium">Display preferences (Jellyfin Web, read-only)</p>
                                <SectionRows>
                                    {displayKeys.map(key => <SectionRow key={key} label={key} value={displayDraft[key] || '—'} mono />)}
                                </SectionRows>
                            </div>
                            : <p className="text-xs text-muted-foreground">No display preferences reported by this server.</p>}
                    <SectionRows>
                        <SectionRow label="Scope" value={maskIds(scope.userId)} mono />
                    </SectionRows>
                </>
            : <>
                {canEveryone && <Select value={shareEveryone ? 'everyone' : 'me'} onValueChange={value => setEveryone(value === 'everyone')}>
                    <SelectTrigger className="h-9 text-xs" aria-label="Settings scope"><SelectValue /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value="me">My profile</SelectItem>
                        <SelectItem value="everyone">Everyone defaults (AIOStreams)</SelectItem>
                    </SelectContent>
                </Select>}
                {shareEveryone && <p className="text-xs text-muted-foreground">The shared defaults partition applies to profiles without their own override.</p>}
                {config.isPending
                    ? <WorkspaceLoading compact label="Reading preferences…" />
                    : config.isError
                        ? <WorkspaceError message={config.error instanceof Error ? config.error.message : 'Could not read preferences.'} onRetry={() => void config.refetch()} />
                        : draft && <>
                            <div className="grid gap-3 sm:grid-cols-2">
                                <div className="space-y-1"><Label htmlFor="jf-audio-language">Audio language</Label><Input id="jf-audio-language" className="h-9 text-xs" placeholder="e.g. eng" value={draft.audio} onChange={event => setDraft({ ...draft, audio: event.target.value })} /></div>
                                <div className="space-y-1"><Label htmlFor="jf-subtitle-language">Subtitle language</Label><Input id="jf-subtitle-language" className="h-9 text-xs" placeholder="e.g. eng" value={draft.subtitle} onChange={event => setDraft({ ...draft, subtitle: event.target.value })} /></div>
                                <div className="space-y-1"><Label>Subtitle mode</Label><Select value={draft.subtitleMode} onValueChange={value => setDraft({ ...draft, subtitleMode: value })}><SelectTrigger className="h-9 text-xs"><SelectValue /></SelectTrigger><SelectContent>{SUBTITLE_MODES.map(mode => <SelectItem key={mode} value={mode}>{mode}</SelectItem>)}</SelectContent></Select></div>
                                <div className="space-y-1.5 pt-1">
                                    <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={draft.rememberAudio} onChange={event => setDraft({ ...draft, rememberAudio: event.target.checked })} />Remember audio track</label>
                                    <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={draft.rememberSubtitle} onChange={event => setDraft({ ...draft, rememberSubtitle: event.target.checked })} />Remember subtitle track</label>
                                    <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={draft.autoplay} onChange={event => setDraft({ ...draft, autoplay: event.target.checked })} />Autoplay next episode</label>
                                </div>
                            </div>
                            {displayKeys.length > 0 && <div className="space-y-2 border-t border-border/30 pt-3">
                                <p className="text-xs font-medium">Display preferences (Jellyfin Web)</p>
                                <div className="grid gap-2 sm:grid-cols-2">
                                    {displayKeys.map(key => <div key={key} className="space-y-1"><Label htmlFor={`jf-display-${key}`} className="font-mono text-[11px]">{key}</Label><Input id={`jf-display-${key}`} className="h-8 text-xs" value={displayDraft[key]} onChange={event => setDisplayDraft({ ...displayDraft, [key]: event.target.value })} /></div>)}
                                </div>
                            </div>}
                            <div className="flex flex-wrap items-center gap-2">
                                <Button size="sm" className="h-9 text-xs" disabled={busy || !caps.preferencesWrite} onClick={() => void save()}>{busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}Save settings</Button>
                                {saved && <span className="text-xs font-medium text-success">{saved}</span>}
                            </div>
                        </>}
                {display.isError && <p className="text-xs text-muted-foreground">Display preferences are unavailable on this server.</p>}
                {error && <WorkspaceError message={error} />}
                <SectionRows>
                    <SectionRow label="Scope" value={scope.everyone ? 'Everyone defaults' : maskIds(scope.userId)} mono />
                </SectionRows>
            </>}
    </SectionCard>
}
