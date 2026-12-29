import { useLongPress } from '@/hooks/useLongPress'
import { cn, getAddonConfigureUrl, getTimeAgo, getSyncScopeLabel } from '@/lib/utils'
import { useUIStore } from '@/store/uiStore'
import { Button } from '@/components/ui/button'
import { AlertCircle, ArrowUpCircle, Copy, FileEdit, Layers, Link2, Loader2, Tag } from 'lucide-react'
import { AnimatedSettingsIcon, AnimatedUpdateIcon } from '../ui/AnimatedIcons'
import { restorationManager } from '@/lib/autopilot/restorationManager'
import { extractAddonParams } from '@/lib/addon-params'

import React from 'react'
import type { SavedAddon, SavedAddonManifestChangeSummary } from '@/types/saved-addon'
import type { Account } from '@/types/account'
import { useEverTrue } from '@/hooks/useEverTrue'
import { getTagColor } from '@/lib/tag-utils'
import { HighlightText } from '@/components/ui/highlight-text'
import { Tooltip } from '@/components/ui/tooltip'
import { SavedAddonDeploymentBadge } from './SavedAddonDeploymentBadge'
import { SavedAddonDialogs, SavedAddonManageMenu } from './SavedAddonShared'

import { PlatformSourceChip } from '@/components/addons/PlatformSourceChip'
import { SavedAddonIcon } from './SavedAddonIcon'
import { StatusDot } from '@/components/common/StatusDot'
import { addonHealthStatus } from '@/components/addons/addon-card-helpers'
import { useSavedAddonActions } from './hooks/useSavedAddonActions'
import { SourceUrlBox } from '@/components/addons/SourceUrlBox'

interface SavedAddonCardProps {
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
  highlight?: string
  manifestChange?: SavedAddonManifestChangeSummary
}

export const SavedAddonCard = React.memo(function SavedAddonCard({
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
  highlight = '',
  manifestChange,
}: SavedAddonCardProps) {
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
  // Availability only; restore state below stays a separate badge with its own meaning.
  const health = savedAddon.health ? addonHealthStatus(savedAddon.health.isOnline) : null

  const handleDelete = () => {
    setShowDeleteDialog(true)
  }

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

  const handleCardActivate = () => {
    if (isLongPressTriggered) return
    if (isSelectionMode && onToggleSelect) {
      onToggleSelect(savedAddon.id)
    }
  }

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
        className={cn(
          "surface-card surface-hover group flex flex-col h-full relative rounded-2xl p-3 sm:p-5",
          isSelectionMode ? "cursor-pointer" : "",
          isSelected
            ? "[--rx-fill:hsl(var(--primary)/0.12)] ring-2 ring-primary/20" : ""
        )}
        onClick={() => {
          if (isLongPressTriggered) return
          if (isSelectionMode && onToggleSelect) {
            onToggleSelect(savedAddon.id)
          }
        }}
        onKeyDown={isSelectionMode ? (e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); handleCardActivate() } } : undefined}
      >
        {isSelected && (
          <div data-theme-part="checkbox" data-state="checked" className="absolute -top-2 -right-2 z-10 w-6 h-6 rounded-full flex items-center justify-center border-2 border-background shadow-lg bg-primary">
            <svg className="w-3.5 h-3.5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
            </svg>
          </div>
        )}

        <div className={isSelectionMode ? 'pointer-events-none flex flex-col flex-1 h-full' : 'flex flex-col flex-1 h-full'}>
          <div className="flex items-start justify-between pb-4">
            <div className="flex items-center gap-3 min-w-0 flex-1">
              <div className="relative w-11 h-11 shrink-0">
                <SavedAddonIcon
                  name={savedAddon.name}
                  addon={savedAddon}
                  alt={savedAddon.name}
                  className="h-full w-full"
                  textClassName="text-lg text-foreground"
                />
                {health && (
                  <StatusDot
                    tone={health.tone}
                    label={health.label}
                    tooltip={getHealthTooltip()}
                    pulse={health.pulse}
                  />
                )}
              </div>

              <div className="flex flex-col min-w-0 pr-2">
                <div className="truncate leading-tight flex items-center gap-2 text-base font-semibold">
                  <HighlightText text={savedAddon.name} highlight={highlight} className="min-w-0 truncate" />
                </div>
                <div className="flex flex-wrap items-center gap-2 mt-0.5 overflow-hidden">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-xs text-muted-foreground/70">
                      v{savedAddon.manifest.version}
                    </span>

                    {(savedAddon.manifest.behaviorHints?.configurable || savedAddon.manifest.behaviorHints?.configurationRequired) && (
                      <Tooltip content="Configure">
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={handleOpenConfiguration}
                          className="ml-1 h-5 w-5 text-muted-foreground hover:text-foreground"
                          aria-label="Configure"
                        >
                          <AnimatedSettingsIcon className="h-3 w-3" />
                        </Button>
                      </Tooltip>
                    )}
                  </div>

                  {(() => {
                    const { params } = extractAddonParams(savedAddon.installUrl)
                    if (!params.tag && !params.variant) return null
                    return (
                      <Tooltip content={`Params: ${params.tag ? `tag=${params.tag}` : ''}${params.tag && params.variant ? ', ' : ''}${params.variant ? `v=${params.variant}` : ''}`}>
                        <span role="img" aria-label="Has addon params" data-theme-part="badge" className="inline-flex items-center justify-center p-0.5 text-primary">
                          {params.tag ? <Tag className="h-3 w-3" aria-hidden="true" /> : <Layers className="h-3 w-3" aria-hidden="true" />}
                        </span>
                      </Tooltip>
                    )
                  })()}
                  {savedAddon.syncWithInstalled && (
                    hasUpdate ? (
                      <Tooltip content={`${manifestChangeLabel || 'A newer version is available to push to your installed accounts'} (${getSyncScopeLabel(savedAddon.syncAccountIds)})`}>
                        <span role="img" aria-label="Update ready" data-theme-part="badge" className="inline-flex items-center justify-center p-0.5 text-warning">
                          <ArrowUpCircle className="h-3 w-3" aria-hidden="true" />
                        </span>
                      </Tooltip>
                    ) : (
                      <Tooltip content={`In sync with your installed accounts (${getSyncScopeLabel(savedAddon.syncAccountIds)})`}>
                        <span role="img" aria-label="In sync" data-theme-part="badge" className="inline-flex items-center justify-center p-0.5 text-success">
                          <Link2 className="h-3 w-3" aria-hidden="true" />
                        </span>
                      </Tooltip>
                    )
                  )}
                  {savedAddon.sourceType === 'cloned-from-account' && (
                    <Tooltip content="Cloned addon">
                      <span role="img" aria-label="Cloned addon" data-theme-part="badge" className="inline-flex items-center justify-center p-0.5 text-primary">
                        <Copy className="h-3 w-3" aria-hidden="true" />
                      </span>
                    </Tooltip>
                  )}
                  {hasManifestShapeChange && (
                    <Tooltip content={manifestChangeLabel || 'Manifest catalogs or resources changed'}>
                      <span role="img" aria-label={manifestChangeLabel || 'Manifest catalogs or resources changed'} data-theme-part="badge" className="inline-flex items-center justify-center p-0.5 text-warning">
                        <FileEdit className="h-3 w-3" aria-hidden="true" />
                      </span>
                    </Tooltip>
                  )}
                  {(() => {
                    const status = restorationManager.getStatus(savedAddon.installUrl)
                    if (status.status === 'restoring') {
                      return (
                        <Tooltip content="Restoring...">
                          <span role="img" aria-label="Restoring..." data-theme-part="badge" className="inline-flex items-center justify-center p-0.5 text-primary">
                            <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                          </span>
                        </Tooltip>
                      )
                    }
                    if (status.circuitState === 'open') {
                      return (
                        <Tooltip content="Auto-restore disabled after repeated failures. 30m cooldown.">
                          <span role="img" aria-label="Auto-restore disabled after repeated failures. 30m cooldown." data-theme-part="badge" className="inline-flex items-center justify-center p-0.5 text-destructive">
                            <AlertCircle className="h-3 w-3" aria-hidden="true" />
                          </span>
                        </Tooltip>
                      )
                    }
                    return null
                  })()}
                </div>
              </div>
            </div>

            <SavedAddonManageMenu
              savedAddon={savedAddon}
              onCopyUrl={handleCopyUrl}
              onConfigure={handleOpenConfiguration}
              onDeploy={() => onDeploy?.(savedAddon.id)}
              onCustomize={() => setShowDetails(true)}
              onDelete={handleDelete}
              triggerClassName="shrink-0 -mr-2 h-7 w-7 flex items-center justify-center text-muted-foreground hover:text-foreground"
              showDeploy
            />
          </div>

          <div className="flex-grow flex flex-col min-w-0 pt-2">
            {((savedAddon.metadata?.customDescription || (savedAddon.manifest.description && savedAddon.manifest.description !== `Addon generated by ${savedAddon.name}`))) && (
              <div className="line-clamp-2 mb-3 text-xs text-muted-foreground leading-relaxed">
                {savedAddon.metadata?.customDescription || savedAddon.manifest.description}
              </div>
            )}

            <SourceUrlBox
              url={savedAddon.installUrl}
              manifest={savedAddon.manifest}
              privacyMode={isPrivacyModeEnabled}
              variant="compact"
              disabled={updating}
              onReplace={handleReplaceUrl}
              successDescription="Library entry, installed copies, and Autopilot rules were updated."
              className="mb-2"
            />


            <div className="flex-grow" />

            <div className="flex flex-wrap gap-1 relative z-20 mt-auto pt-2" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
              {hasUpdate && onUpdate && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleUpdate}
                  disabled={updating}
                  className="surface-pill h-6 px-2.5 gap-1 text-xs font-semibold text-primary [--rx-fill:hsl(var(--primary)/0.14)] shrink-0"
                >
                  {updating ? 'Updating...' : <><AnimatedUpdateIcon className="h-3 w-3" isAnimating={updating} /> {hasVersionUpdate ? 'Update' : 'Refresh'}</>}
                </Button>
              )}
              {savedAddon.tags.map((tag) => {
                const color = getTagColor(tag)
                return (
                  <span
                    key={tag}
                    data-theme-part="badge"
                    className="surface-pill text-xs pointer-events-none px-2 py-0 rounded-full leading-5 font-medium"
                    style={{ '--rx-fill': color.fill, color: color.text } as React.CSSProperties}
                  >
                    {tag}
                  </span>
                )
              })}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-3 mt-2">
              <div className={cn('flex flex-1 items-center gap-1.5', profileName ? 'min-w-[6rem]' : 'min-w-0')}>
                {profileName && (
                  <span className="text-xs text-foreground/60 whitespace-normal break-words line-clamp-2">
                    {profileName}
                  </span>
                )}
              </div>
              <div className="flex max-w-full flex-wrap items-center gap-1.5">
                {/* Platforms the accounts that contain this addon sync it to - derived
                    only from the deployment summary's matching configured URLs. */}
                <PlatformSourceChip accounts={deployedAccounts} addon={{ transportUrl: savedAddon.installUrl }} scope="addon" />
                <SavedAddonDeploymentBadge accounts={deployedAccounts} />
                {savedAddon.createdAt && (
                  <span className="text-xs text-muted-foreground/60 tabular-nums shrink-0">
                    Added {getTimeAgo(new Date(savedAddon.createdAt))}
                  </span>
                )}
              </div>
            </div>
          </div>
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
