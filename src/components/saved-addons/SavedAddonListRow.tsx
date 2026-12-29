import type { SavedAddon, SavedAddonManifestChangeSummary } from '@/types/saved-addon'
import type { Account } from '@/types/account'
import { getAddonConfigureUrl, cn, getTimeAgo, getSyncScopeLabel } from '@/lib/utils'
import { useLongPress } from '@/hooks/useLongPress'
import { FileEdit, Layers, Check, Tag, Link2, ArrowUpCircle } from 'lucide-react'
import { Tooltip } from '@/components/ui/tooltip'
import { AnimatedSettingsIcon, AnimatedUpdateIcon } from '../ui/AnimatedIcons'
import { useUIStore } from '@/store/uiStore'
import { memo, type CSSProperties } from 'react'
import { useEverTrue } from '@/hooks/useEverTrue'
import { getTagColor } from '@/lib/tag-utils'
import { Button } from '@/components/ui/button'
import { SavedAddonDeploymentBadge } from './SavedAddonDeploymentBadge'
import { SavedAddonDialogs, SavedAddonManageMenu } from './SavedAddonShared'
import { PlatformSourceChip } from '@/components/addons/PlatformSourceChip'
import { SavedAddonIcon } from './SavedAddonIcon'
import { StatusDot } from '@/components/common/StatusDot'
import { useSavedAddonActions } from './hooks/useSavedAddonActions'
import { SourceUrlBox } from '@/components/addons/SourceUrlBox'
import { extractAddonParams } from '@/lib/addon-params'

interface SavedAddonListRowProps {
    savedAddon: SavedAddon
    latestVersion?: string
    onUpdate?: (savedAddonId: string, addonName: string) => Promise<void>
    onDeploy?: (savedAddonId: string) => void
    isSelectionMode?: boolean
    isSelected?: boolean
    onToggleSelect?: (id: string) => void
    onLongPress?: (id: string) => void
    profileName?: string
    deployedAccounts?: Account[]
    manifestChange?: SavedAddonManifestChangeSummary
}

export const SavedAddonListRow = memo(function SavedAddonListRow({
    savedAddon,
    latestVersion,
    onUpdate,
    onDeploy,
    isSelectionMode,
    isSelected,
    onToggleSelect,
    onLongPress,
    profileName,
    deployedAccounts = [],
    manifestChange,
}: SavedAddonListRowProps) {
    const isPrivacyModeEnabled = useUIStore((state) => state.isPrivacyModeEnabled)

    const {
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
    } = useSavedAddonActions({ savedAddon, latestVersion, manifestChange, onUpdate })
    const detailsMounted = useEverTrue(showDetails)
    const deleteMounted = useEverTrue(showDeleteDialog)

    const handleOpenConfiguration = (e: React.MouseEvent) => {
        e.stopPropagation()
        const configUrl = getAddonConfigureUrl(savedAddon.installUrl)
        if (configUrl === '#') return
        window.open(configUrl, '_blank', 'noopener,noreferrer')
    }

    const { isLongPressTriggered, ...longPressProps } = useLongPress(() => {
        if (!isSelectionMode && onLongPress) {
            onLongPress(savedAddon.id)
        }
    })

    if (isDeletePending) return null

    return (
        <>
            <div
                data-theme-part="addon-card"
                data-selected={Boolean(isSelected)}
                {...longPressProps}
                role={isSelectionMode ? "button" : "group"}
                aria-label={savedAddon.name}
                aria-pressed={isSelectionMode ? Boolean(isSelected) : undefined}
                tabIndex={0}
                onKeyDown={isSelectionMode && onToggleSelect ? (e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onToggleSelect(savedAddon.id) } } : undefined}
                className={cn(
                    "surface-card surface-hover group flex items-center gap-2 px-3 py-3 rounded-2xl sm:gap-3 sm:px-4",
                    isSelected
                        ? "[--rx-fill:hsl(var(--muted)/0.55)]" : "",
                    isSelectionMode && "cursor-pointer"
                )}
                onClick={() => {
                    if (isLongPressTriggered) return
                    if (isSelectionMode && onToggleSelect) onToggleSelect(savedAddon.id)
                }}
            >
                {isSelectionMode && (
                    <div data-theme-part="checkbox" data-state={isSelected ? 'checked' : 'unchecked'} className={cn(
                        "shrink-0 w-5 h-5 rounded-md border-2 flex items-center justify-center transition-colors",
                        isSelected ? "bg-primary border-primary" : "border-border/40"
                    )}>
                        {isSelected && <Check className="w-3 h-3 text-white" />}
                    </div>
                )}


                <div className="relative w-9 h-9 shrink-0">
                    <SavedAddonIcon
                        name={savedAddon.name}
                        addon={savedAddon}
                        alt={savedAddon.name}
                        className="h-full w-full"
                        textClassName="text-sm"
                    />
                    {savedAddon.health && (
                        <StatusDot
                            tone={savedAddon.health.isOnline ? 'success' : 'destructive'}
                            label={savedAddon.health.isOnline ? 'Online' : 'Offline'}
                            tooltip={getHealthTooltip()}
                            pulse={savedAddon.health.isOnline}
                        />
                    )}
                </div>


                <div className="flex-1 min-w-0">

                    <div className="flex items-center gap-2 min-w-0">
                        <span className="text-sm font-semibold truncate">{savedAddon.name}</span>
                        <span className="hidden text-xs text-muted-foreground/60 shrink-0 min-[380px]:inline">v{savedAddon.manifest.version}</span>
                        {(savedAddon.manifest.behaviorHints?.configurable || savedAddon.manifest.behaviorHints?.configurationRequired) && (
                            <Tooltip content="Configure">
                                <Button
                                    variant="ghost"
                                    size="icon"
                                    onClick={handleOpenConfiguration}
                                    className="h-5 w-5 shrink-0 text-muted-foreground hover:text-foreground"
                                    aria-label="Configure"
                                >
                                    <AnimatedSettingsIcon className="h-3 w-3" />
                                </Button>
                            </Tooltip>
                        )}
                        {savedAddon.syncWithInstalled && (
                            hasUpdate ? (
                                <Tooltip content={`${manifestChangeLabel || 'A newer version is available to push to your installed accounts'} (${getSyncScopeLabel(savedAddon.syncAccountIds)})`} side="top">
                                    <span role="img" aria-label="Update ready" data-theme-part="badge" className="surface-pill inline-flex items-center justify-center rounded-full p-1 text-warning [--rx-fill:hsl(var(--warning)/0.12)] shrink-0">
                                        <ArrowUpCircle className="h-3 w-3" aria-hidden="true" />
                                    </span>
                                </Tooltip>
                            ) : (
                                <Tooltip content={`In sync with your installed accounts (${getSyncScopeLabel(savedAddon.syncAccountIds)})`} side="top">
                                    <span role="img" aria-label="In sync" data-theme-part="badge" className="surface-pill inline-flex items-center justify-center rounded-full p-1 text-success [--rx-fill:hsl(var(--success)/0.12)] shrink-0">
                                        <Link2 className="h-3 w-3" aria-hidden="true" />
                                    </span>
                                </Tooltip>
                            )
                        )}
                        {hasManifestShapeChange && (
                            <Tooltip content={manifestChangeLabel || 'Manifest catalogs or resources changed'} side="top">
                                <span role="img" aria-label={manifestChangeLabel || 'Manifest catalogs or resources changed'} data-theme-part="badge" className="surface-pill inline-flex items-center justify-center rounded-full p-1 text-warning [--rx-fill:hsl(var(--warning)/0.12)]">
                                    <FileEdit className="h-3 w-3" aria-hidden="true" />
                                </span>
                            </Tooltip>
                        )}
                        {hasUpdate && onUpdate && (
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={handleUpdate}
                                disabled={updating}
                                className="surface-pill h-6 px-2 py-0 text-xs font-semibold text-warning [--rx-fill:hsl(var(--warning)/0.14)] gap-1 shrink-0"
                            >
                                <AnimatedUpdateIcon className="h-2.5 w-2.5" isAnimating={updating} />
                                {updating ? '...' : hasVersionUpdate ? 'Update' : 'Refresh'}
                            </Button>
                        )}
                    </div>


                    <div className="flex items-center gap-1.5 mt-0.5 text-xs text-muted-foreground/60 min-w-0">
                        <SourceUrlBox
                            url={savedAddon.installUrl}
                            manifest={savedAddon.manifest}
                            privacyMode={isPrivacyModeEnabled}
                            variant="compact"
                            disabled={updating}
                            onReplace={handleReplaceUrl}
                            successDescription="Library entry, installed copies, and Autopilot rules were updated."
                            className="max-w-[180px] shrink basis-[150px] py-0.5 sm:max-w-[260px] sm:basis-[220px]"
                        />
                        {savedAddon.tags.length > 0 && (
                            <>
                                <span className="hidden shrink-0 sm:inline">·</span>
                                <div
                                    className="hidden items-center gap-1 min-w-0 overflow-hidden sm:flex"
                                    onClick={(e) => e.stopPropagation()}
                                >
                                    {savedAddon.tags.slice(0, 2).map((tag) => {
                                        const color = getTagColor(tag)
                                        return (
                                            <span
                                                key={tag}
                                                data-theme-part="badge"
                                                className="surface-pill text-xs pointer-events-none px-2 py-0 rounded-full shrink-0 leading-5 font-medium"
                                                style={{ '--rx-fill': color.fill, color: color.text } as CSSProperties}
                                            >
                                                {tag}
                                            </span>
                                        )
                                    })}
                                    {savedAddon.tags.length > 2 && (
                                        <span className="text-xs text-muted-foreground/60 shrink-0">+{savedAddon.tags.length - 2}</span>
                                    )}
                                </div>
                            </>
                        )}
                        {profileName && (
                            <>
                                <span className="hidden shrink-0 sm:inline">·</span>
                                <span className="hidden truncate text-foreground/60 sm:inline">{profileName}</span>
                            </>
                        )}
                        {(() => { const p = extractAddonParams(savedAddon.installUrl).params; if (!p.tag && !p.variant) return null; return (
                            <>
                                <span className="hidden shrink-0 sm:inline">·</span>
                                <span data-theme-part="badge" className="surface-pill inline-flex items-center gap-0.5 rounded-full px-1.5 text-[11px] font-medium text-primary [--rx-fill:hsl(var(--primary)/0.1)]">
                                    {p.tag ? <Tag className="h-2.5 w-2.5" /> : <Layers className="h-2.5 w-2.5" />}
                                    {p.tag || p.variant}
                                </span>
                            </>
                        ) })()}
                        {deployedAccounts.length > 0 && (
                            <>
                                <span className="hidden shrink-0 sm:inline">·</span>
                                {/* Platforms the accounts that contain this addon sync it
                                    to — derived only from matching configured URLs. */}
                                <PlatformSourceChip accounts={deployedAccounts} addon={{ transportUrl: savedAddon.installUrl }} scope="addon" className="hidden sm:inline-flex" />
                                <span className="hidden shrink-0 sm:inline">·</span>
                                <SavedAddonDeploymentBadge accounts={deployedAccounts} className="hidden sm:inline-flex" />
                            </>
                        )}
                        <span className="hidden shrink-0 min-[380px]:inline">·</span>
                        <span className="hidden shrink-0 min-[380px]:inline">Saved {getTimeAgo(new Date(savedAddon.createdAt))}</span>
                    </div>
                </div>

                <div className="shrink-0">
                    <SavedAddonManageMenu
                        savedAddon={savedAddon}
                        onCopyUrl={handleCopyUrl}
                        onConfigure={handleOpenConfiguration}
                        onDeploy={onDeploy ? () => onDeploy(savedAddon.id) : undefined}
                        onCustomize={() => setShowDetails(true)}
                        onDelete={() => setShowDeleteDialog(true)}
                        triggerClassName="h-7 w-7 flex items-center justify-center text-muted-foreground hover:text-foreground"
                        showDeploy={Boolean(onDeploy)}
                    />
                </div>
            </div>

            <SavedAddonDialogs
                savedAddon={savedAddon}
                deployedAccounts={deployedAccounts}
                detailsOpen={showDetails}
                onDetailsOpenChange={setShowDetails}
                detailsMounted={detailsMounted}
                deleteOpen={showDeleteDialog}
                onDeleteOpenChange={setShowDeleteDialog}
                deleteMounted={deleteMounted}
                onConfirmDelete={handleConfirmDelete}
            />
        </>
    )
})
