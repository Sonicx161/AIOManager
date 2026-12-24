import { ClipboardCopy } from 'lucide-react'
import { SectionCard, SectionRow, SectionRows } from '../workspace'
import { CopyField } from './CopyField'
import { useAIOStreamsConfig } from './use-aiostreams-config'
import { workspaceProductLabel } from '@/lib/jellyfin/workspace-control'
import { useUIStore } from '@/store/uiStore'
import { maskIds } from '@/lib/mask-ids'
import { maskUrlLevel } from '@/lib/utils'
import type { JellyfinWorkspace } from './use-workspace'

interface AddressProfile { id: string; name: string; address?: string; hidden?: boolean }

function profileAddresses(userData: Record<string, unknown>): AddressProfile[] {
    const rows = Array.isArray(userData.profiles) ? userData.profiles : []
    return rows.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object' && !Array.isArray(row))
        .filter(row => typeof row.id === 'string' && row.id !== '' && typeof row.address === 'string' && row.address !== '')
        .map(row => ({ id: row.id as string, name: typeof row.name === 'string' ? row.name : row.id as string, address: row.address as string, hidden: row.hidden === true }))
}

export function ClientSetupCard({ workspace }: { workspace: JellyfinWorkspace }) {
    const { connection, secret, facade, product, user } = workspace
    const privacyOn = useUIStore(s => s.isPrivacyModeEnabled)
    const urlLevel = useUIStore(s => s.privacyLevelUrls)
    const maskedAddress = secret ? maskIds(maskUrlLevel(secret.baseUrl, privacyOn ? urlLevel : 0)) : undefined
    const addresses = useAIOStreamsConfig(facade, { select: profileAddresses })
    const userName = user?.Name || connection.mediaServer?.userName || ''
    const passwordHint = facade?.configPassword ? 'Use the configuration password saved in your vault.' : 'Use the password you set for this account.'
    return <SectionCard
        title="Client setup"
        description="Copy-ready details for signing another Jellyfin app in to this connection."
        action={<ClipboardCopy className="h-4 w-4 text-muted-foreground" />}
    >
        <div className="divide-y divide-border/30">
            {secret && <CopyField label="Server address" value={secret.baseUrl} display={maskedAddress} />}
            {facade?.kind === 'aiostreams' && <CopyField label="Sign-in picker" value={`${facade.serverBaseUrl}/jellyfin`} hint="Shows the profile picker for this AIOStreams instance." />}
            {facade && <CopyField label="Username" value={userName || facade.uuid} hint={facade.kind === 'aiostreams'
                ? `AIOStreams also accepts ${facade.uuid} (owner) or ${facade.uuid}/profile for one profile.`
                : 'Use the profile name shown in AIOMetadata.'} />}
            {facade?.kind === 'aiostreams' && addresses.data?.map(profile => <CopyField
                key={profile.id}
                label={`${profile.name} address`}
                value={`${facade.serverBaseUrl}/jellyfin/p/${profile.address}`}
                hint={profile.hidden ? 'Hidden profile: its own address is the way in.' : undefined}
            />)}
            <CopyField label="Password hint" value={passwordHint} hint={product === 'aiostreams' ? 'A locked profile signs in with the password plus /PIN.' : product === 'aiometadata' ? 'Use the profile name from AIOMetadata.' : undefined} />
        </div>
        <SectionRows>
            <SectionRow label="Product" value={workspaceProductLabel(product)} />
            <SectionRow label="Remote user" value={userName || 'Unavailable'} />
            {connection.mediaServer?.serverName && <SectionRow label="Server name" value={connection.mediaServer.serverName} />}
            {connection.mediaServer?.version && <SectionRow label="API version" value={connection.mediaServer.version} />}
        </SectionRows>
    </SectionCard>
}
