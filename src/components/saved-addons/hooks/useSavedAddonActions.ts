import { useState } from 'react'
import { useAddonStore } from '@/store/addonStore'
import { useToast } from '@/hooks/use-toast'
import { isNewerVersion, getTimeAgo } from '@/lib/utils'
import { describeManifestChanges } from '@/lib/addon-manifest-diff'
import { formatLatencyMs } from '@/components/addons/addon-card-helpers'
import { copyToClipboard } from '@/lib/clipboard'
import { scheduleUndoable, useIsUndoPending } from '@/lib/undo-action'
import type { SavedAddon, SavedAddonManifestChangeSummary } from '@/types/saved-addon'
import type { AddonDescriptor } from '@/types/addon'

interface SavedAddonActionsOptions {
    savedAddon: SavedAddon
    latestVersion?: string
    manifestChange?: SavedAddonManifestChangeSummary
    onUpdate?: (savedAddonId: string, addonName: string) => Promise<void>
}

export function useSavedAddonActions({ savedAddon, latestVersion, manifestChange, onUpdate }: SavedAddonActionsOptions) {
    const deleteSavedAddon = useAddonStore(s => s.deleteSavedAddon)
    const replaceTransportUrlUniversally = useAddonStore(s => s.replaceTransportUrlUniversally)
    const { toast } = useToast()

    const [showDetails, setShowDetails] = useState(false)
    const [showDeleteDialog, setShowDeleteDialog] = useState(false)
    const [updating, setUpdating] = useState(false)
    const isDeletePending = useIsUndoPending('saved-addon-delete', savedAddon.id)

    const hasVersionUpdate = latestVersion ? isNewerVersion(savedAddon.manifest.version, latestVersion) : false
    const hasManifestShapeChange = !!manifestChange?.hasManifestShapeChange
    const hasUpdate = hasVersionUpdate || hasManifestShapeChange
    const manifestChangeLabel = manifestChange ? describeManifestChanges(manifestChange) : ''

    // Undo window: hide now, commit only when the toast expires.
    // Cancelling releases the pending flag and the card reappears unchanged.
    const handleConfirmDelete = async () => {
        setShowDeleteDialog(false)
        if (isDeletePending) return
        scheduleUndoable({
            scope: 'saved-addon-delete',
            ids: [savedAddon.id],
            title: `Deleting ${savedAddon.name}`,
            commit: () => deleteSavedAddon(savedAddon.id),
        })
    }

    const handleCopyUrl = async (e: React.MouseEvent) => {
        e.stopPropagation()
        if (await copyToClipboard(savedAddon.installUrl)) {
            toast({
                title: 'URL Copied',
                description: 'Addon install URL copied to clipboard',
            })
        } else {
            toast({
                variant: 'destructive',
                title: 'Could not copy URL',
                description: 'Copying to the clipboard failed on this connection.',
            })
        }
    }

    const handleUpdate = async (e?: React.MouseEvent) => {
        e?.stopPropagation()
        if (!onUpdate) return
        setUpdating(true)
        try {
            await onUpdate(savedAddon.id, savedAddon.name)
        } finally {
            setUpdating(false)
        }
    }

    const handleReplaceUrl = async (descriptor: AddonDescriptor, requestedUrl: string) => {
        return replaceTransportUrlUniversally(savedAddon.id, savedAddon.installUrl, descriptor.transportUrl || requestedUrl, undefined, descriptor)
    }

    const getHealthTooltip = () => {
        if (!savedAddon.health) return 'Health not checked'
        const status = savedAddon.health.isOnline ? 'Online' : 'Offline'
        const latency = formatLatencyMs(savedAddon.health.latencyMs)
        const error = savedAddon.health.error ? ` (${savedAddon.health.error})` : ''
        const lastChecked = new Date(savedAddon.health.lastChecked)
        const timeAgo = getTimeAgo(lastChecked)
        return `${status}${latency ? ` · ${latency}` : ''}${error}\nLast checked: ${timeAgo}`
    }

    return {
        showDetails,
        setShowDetails,
        showDeleteDialog,
        setShowDeleteDialog,
        updating,
        hasUpdate,
        hasVersionUpdate,
        hasManifestShapeChange,
        manifestChangeLabel,
        handleConfirmDelete,
        isDeletePending,
        handleCopyUrl,
        handleUpdate,
        handleReplaceUrl,
        getHealthTooltip,
    }
}
