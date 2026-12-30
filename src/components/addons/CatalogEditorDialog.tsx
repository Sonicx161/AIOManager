import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { toast } from '@/hooks/use-toast'
import { cn } from '@/lib/utils'
import { AddonDescriptor, Catalog } from '@/types/addon'
import type { Connection } from '@/types/connection'
import { isCinemetaAddon } from '@/lib/cinemeta-utils'
import {
    applyHomeVisibility,
    getHomeVisibilityBulkState,
    isCatalogHiddenFromHome,
    isCatalogHomeEligible,
    setCatalogHomeVisibility,
} from '@/lib/catalog-home-visibility'
import {
    DndContext,
    closestCenter,
    MouseSensor,
    TouchSensor,
    KeyboardSensor,
    useSensor,
    useSensors,
    DragEndEvent,
} from '@dnd-kit/core'
import {
    arrayMove,
    SortableContext,
    sortableKeyboardCoordinates,
    useSortable,
    verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { GripVertical, Home, Trash2, Info } from 'lucide-react'
import { filterCatalogsByRemovals } from '@/lib/catalog-removal'
import { catalogSaveCopy, isPureNuvio, type PlatformHonesty } from '@/lib/nuvio-honesty'
import { useState, useEffect } from 'react'

interface SortableCatalogItemProps {
    catalog: Catalog & { _tempId: string }
    onRename: (id: string, name: string) => void
    onDelete: (id: string) => void
    onToggleHome: (id: string) => void
    stremioOnly?: boolean
    nuvioHome?: boolean
}

function SortableCatalogItem({ catalog, onRename, onDelete, onToggleHome, stremioOnly, nuvioHome }: SortableCatalogItemProps) {
    const {
        attributes,
        listeners,
        setNodeRef,
        transform,
        transition,
        isDragging,
    } = useSortable({ id: catalog._tempId })

    const isHiddenFromHome = isCatalogHiddenFromHome(catalog)
    const canShowOnHome = isCatalogHomeEligible(catalog)

    const homeTooltip = (!canShowOnHome
        ? 'Can’t show on Home: this catalog requires a filter'
        : isHiddenFromHome
            ? 'Show on Home'
            : 'Hide from Home') + (stremioOnly && canShowOnHome ? ' (Stremio only)' : '')
    const homeLabel = !canShowOnHome
        ? `${catalog.name || catalog.id} can’t be shown on Home`
        : isHiddenFromHome
            ? `Show ${catalog.name || catalog.id} on Home`
            : `Hide ${catalog.name || catalog.id} from Home`

    const style = {
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.5 : 1,
    }

    return (
        <div
            data-theme-part="addon-card"
            ref={setNodeRef}
            style={style}
            className={cn(
                'group grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-xl border border-border/45 bg-card p-2.5 transition-[border-color,background-color,box-shadow,transform,opacity]',
                'hover:border-border/70 hover:bg-muted/20',
                isDragging ? 'scale-[0.99] border-primary/35 bg-primary/10 shadow-lg' : ''
            )}
        >
            <Tooltip content="Drag to reorder" side="top">
            <button
                {...attributes}
                {...listeners}
                type="button"
                data-theme-part="button"
                aria-label={`Drag ${catalog.name || catalog.id} to reorder`}
                className="flex h-10 w-10 shrink-0 touch-none cursor-grab items-center justify-center rounded-lg border border-border/45 surface-well text-muted-foreground transition-colors hover:border-border/70 hover:bg-accent hover:text-foreground active:cursor-grabbing"
                style={{ touchAction: 'none' }}
            >
                <GripVertical className="h-4 w-4" />
            </button>
            </Tooltip>

            <div className="flex-1 min-w-0">
                <Input
                    value={catalog.name || ''}
                    placeholder={`${catalog.type} - ${catalog.id}`}
                    onChange={(e) => onRename(catalog._tempId, e.target.value)}
                    className="h-9 rounded-lg text-sm font-medium"
                />
                <div className="mt-1 truncate px-1 text-xs text-muted-foreground">
                    Type: {catalog.type} • ID: {catalog.id}
                </div>
            </div>

            <div className="flex shrink-0 items-center gap-1">
                <Tooltip content={homeTooltip} side="top">
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => canShowOnHome && onToggleHome(catalog._tempId)}
                        aria-disabled={!canShowOnHome}
                        className={cn(
                            'h-9 w-9 rounded-full transition-colors',
                            !canShowOnHome
                                ? 'cursor-not-allowed text-muted-foreground/30 hover:bg-transparent'
                                : isHiddenFromHome
                                    ? 'text-muted-foreground/50 hover:bg-muted/40 hover:text-muted-foreground'
                                    : 'text-primary hover:bg-primary/10'
                        )}
                        aria-label={homeLabel}
                    >
                        <Home className="h-4 w-4" />
                    </Button>
                </Tooltip>
                <Tooltip content={stremioOnly ? `Delete catalog (Stremio only)` : 'Delete catalog'} side="top">
                <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() => onDelete(catalog._tempId)}
                    className="h-9 w-9 rounded-full text-destructive/75 hover:bg-destructive/10 hover:text-destructive"
                    aria-label={`Delete ${catalog.name || catalog.id}${stremioOnly || nuvioHome ? ' (Stremio only)' : ''}`}
                    title={nuvioHome ? 'Delete applies to Stremio only' : undefined}
                >
                    <Trash2 className="h-4 w-4" />
                </Button>
                </Tooltip>
            </div>
        </div>
    )
}

interface CatalogEditorDialogProps {
    open: boolean
    onOpenChange: (open: boolean) => void
    addon: AddonDescriptor
    onSave: (updatedAddon: AddonDescriptor) => Promise<void>
    platformHonesty?: PlatformHonesty
    /** When set, this account also has a Nuvio connection whose Home layout
     *  fans out from AddonCard.handleSaveCatalogs (not from handleSave). */
    nuvioHome?: { accountId: string; connection: Connection } | null
}

export function CatalogEditorDialog({
    open,
    onOpenChange,
    addon,
    onSave,
    platformHonesty,
    nuvioHome,
}: CatalogEditorDialogProps) {
    const honesty = platformHonesty || { hasNuvio: false, hasStremio: false }
    const pureNuvio = isPureNuvio(honesty)
    const [catalogs, setCatalogs] = useState<(Catalog & { _tempId: string })[]>([])
    const [saving, setSaving] = useState(false)
    const [hasChanges, setHasChanges] = useState(false)

    const sensors = useSensors(
        useSensor(MouseSensor, {
            activationConstraint: {
                distance: 5,
            },
        }),
        useSensor(TouchSensor, {
            activationConstraint: {
                delay: 200,
                tolerance: 5,
            },
        }),
        useSensor(KeyboardSensor, {
            coordinateGetter: sortableKeyboardCoordinates,
        })
    )

    useEffect(() => {
        if (open && addon.manifest.catalogs) {
            const overrideCatalogs = addon.catalogOverrides?.catalogs
            const sourceCatalogs = overrideCatalogs || addon.manifest.catalogs

            const effectiveCatalogs = (overrideCatalogs
                ? sourceCatalogs
                : filterCatalogsByRemovals(sourceCatalogs, addon.catalogOverrides?.removed))
                .map((cat, idx) => ({
                    ...cat,
                    _tempId: `${cat.id}-${cat.type}-${idx}`,
                }))

            setCatalogs(effectiveCatalogs)
            setHasChanges(false)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open])

    const handleDragEnd = (event: DragEndEvent) => {
        const { active, over } = event

        if (over && active.id !== over.id) {
            setCatalogs((items) => {
                const oldIndex = items.findIndex((item) => item._tempId === active.id)
                const newIndex = items.findIndex((item) => item._tempId === over.id)
                setHasChanges(true)
                return arrayMove(items, oldIndex, newIndex)
            })
        }
    }

    const handleRename = (id: string, name: string) => {
        setCatalogs((items) =>
            items.map((item) =>
                item._tempId === id ? { ...item, name } : item
            )
        )
        setHasChanges(true)
    }

    const handleDelete = (id: string) => {
        setCatalogs((items) => items.filter((item) => item._tempId !== id))
        setHasChanges(true)
    }

    const handleToggleHome = (id: string) => {
        setCatalogs((items) => items.map((item) => {
            if (item._tempId !== id) return item
            return setCatalogHomeVisibility(item, isCatalogHiddenFromHome(item))
        }))
        setHasChanges(true)
    }

    const handleBulkHomeVisibility = (showOnHome: boolean) => {
        const next = applyHomeVisibility(catalogs, showOnHome)
        if (next.every((item, index) => item === catalogs[index])) return
        setCatalogs(next)
        setHasChanges(true)
    }

    const handleSave = async () => {
        setSaving(true)
        try {
            const cleanedCatalogs: Catalog[] = catalogs.map(({ _tempId, ...rest }) => rest)

            const updatedAddon: AddonDescriptor = {
                ...addon,
                manifest: {
                    ...addon.manifest,
                    catalogs: cleanedCatalogs,
                },
                catalogOverrides: {
                    ...addon.catalogOverrides,
                    removed: [],
                    catalogs: cleanedCatalogs,
                }
            }

            await onSave(updatedAddon)

            const copy = catalogSaveCopy(honesty)
            toast({
                title: copy.title,
                description: copy.description(addon.manifest.name),
            })

            onOpenChange(false)
        } catch (error) {
            toast({
                variant: 'destructive',
                title: 'Failed to Save',
                description: error instanceof Error ? error.message : 'Unknown error',
            })
        } finally {
            setSaving(false)
        }
    }

    const handleReset = async () => {
        setSaving(true)
        try {
            const { fetchAddonManifest } = await import('@/api/addons')
            const fresh = await fetchAddonManifest(addon.transportUrl)

            if (fresh.manifest.catalogs) {
                const freshCatalogs = fresh.manifest.catalogs.map((cat, idx) => ({
                    ...cat,
                    _tempId: `${cat.id}-${cat.type}-${idx}`,
                }))
                setCatalogs(freshCatalogs)
                setHasChanges(true)
                toast({
                    title: 'Catalogs Reset',
                    description: 'Loaded original catalogs from addon. Click Save to apply.',
                })
            }
        } catch (error) {
            toast({
                variant: 'destructive',
                title: 'Reset Failed',
                description: 'Could not fetch original manifest.',
            })
        } finally {
            setSaving(false)
        }
    }

    const catalogCount = catalogs.length
    const isCinemeta = isCinemetaAddon(addon)
    const homeBulkState = getHomeVisibilityBulkState(catalogs)

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="max-h-[88vh] overflow-hidden sm:max-w-lg flex flex-col">
                <DialogHeader>
                    <DialogTitle>Edit Catalogs: {addon.manifest.name}</DialogTitle>
                    <DialogDescription>
                        Drag to reorder, rename, or delete catalogs. {catalogCount} catalog{catalogCount !== 1 ? 's' : ''}.
                    </DialogDescription>
                </DialogHeader>
                {isCinemeta && (
                    <div className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
                        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
                        <span>
                            Stremio keeps official Cinemeta catalog labels, so renames may still show as Popular, New, or Featured there. Deleting and reordering Cinemeta catalogs still applies.
                        </span>
                    </div>
                )}
                {pureNuvio && !nuvioHome && (
                    <div className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
                        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
                        <span>
                            Show/hide, rename and reorder also apply to Home on Nuvio. Delete and catalog filters apply to Stremio only. Home visibility is managed in App Setup, Home layout.
                        </span>
                    </div>
                )}
                {honesty.hasNuvio && honesty.hasStremio && !nuvioHome && (
                    <div className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
                        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
                        <span>
                            Catalog changes apply to Stremio accounts, and show/hide, rename and reorder also apply to Home on Nuvio. Delete and catalog filters apply to Stremio only.
                        </span>
                    </div>
                )}

                {nuvioHome && (
                    <div className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
                        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>
                            Show/hide, rename and reorder also apply to Home on Nuvio. Delete and catalog filters apply to Stremio only. Home visibility is managed in App Setup ▸ Home layout.
                        </span>
                    </div>
                )}

                {homeBulkState.eligibleCount > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border/45 surface-well px-2 py-1.5">
                        <span className="mr-auto inline-flex items-center gap-1.5 px-1 text-xs font-semibold text-muted-foreground">
                            <Home className="h-3.5 w-3.5" />
                            Show on Home
                        </span>
                        <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => handleBulkHomeVisibility(true)}
                            disabled={!homeBulkState.canEnableAll || saving}
                            aria-label="Enable Show on Home for all eligible catalogs"
                            className="h-11 sm:h-7 rounded-full border border-border/50 px-3 text-xs font-semibold text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-offset-1 disabled:border-border disabled:text-foreground/60 disabled:opacity-100 sm:px-2.5"
                        >
                            Enable All
                        </Button>
                        <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => handleBulkHomeVisibility(false)}
                            disabled={!homeBulkState.canDisableAll || saving}
                            aria-label="Disable Show on Home for all eligible catalogs"
                            className="h-11 sm:h-7 rounded-full border border-border/50 px-3 text-xs font-semibold text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-offset-1 disabled:border-border disabled:text-foreground/60 disabled:opacity-100 sm:px-2.5"
                        >
                            Disable All
                        </Button>
                    </div>
                )}

                <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] -mr-2 pr-3 py-4">
                    {catalogs.length === 0 ? (
                        <div className="rounded-xl border border-dashed border-border/45 surface-well py-10 text-center text-sm text-muted-foreground">
                            This addon has no catalogs
                        </div>
                    ) : (
                        <DndContext
                            sensors={sensors}
                            collisionDetection={closestCenter}
                            onDragEnd={handleDragEnd}
                        >
                            <SortableContext
                                items={catalogs.map((c) => c._tempId)}
                                strategy={verticalListSortingStrategy}
                            >
                                <div data-no-sheet-drag="" className="space-y-2">
                                    {catalogs.map((catalog) => (
                                        <SortableCatalogItem
                                            key={catalog._tempId}
                                            catalog={catalog}
                                            onRename={handleRename}
                                            onDelete={handleDelete}
                                            onToggleHome={handleToggleHome}
                                            stremioOnly={pureNuvio}
                                            nuvioHome={!!nuvioHome}
                                        />
                                    ))}
                                </div>
                            </SortableContext>
                        </DndContext>
                    )}
                </div>

                <DialogFooter>
                    <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={handleReset}
                        disabled={saving}
                        className="mr-auto text-muted-foreground hover:text-foreground"
                    >
                        Default
                    </Button>
                    <Button variant="subtle" onClick={() => onOpenChange(false)} disabled={saving}>
                        Cancel
                    </Button>
                    <Button onClick={handleSave} disabled={!hasChanges || saving}>
                        {saving ? 'Saving...' : 'Save Changes'}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
