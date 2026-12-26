import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { ViewModeToggle } from '@/components/ui/view-mode-toggle'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select"
import { useAddonStore } from '@/store/addonStore'
import { useAccountStore } from '@/store/accountStore'
import { useUIStore } from '@/store/uiStore'
import { useProfileStore } from '@/store/profileStore'
import { AddonDescriptor } from '@/types/addon'
import { useState, useMemo } from 'react'
import { Search, Filter, Check, AlertCircle, Package, ShieldCheck, Loader2, Tag, Layers, ListChecks, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { AddonTag } from './AddonTag'
import { AddonIcon } from '@/components/ui/addon-icon'
import { extractAddonParams } from '@/lib/addon-params'
import { installStopMessage } from '@/lib/bulk-result'
import { toggleSetValue } from '@/lib/set-utils'

interface InstallSavedAddonDialogProps {
  accountId: string
  accountAuthKey: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onSuccess?: () => void
  installedAddons?: AddonDescriptor[]
}

export function InstallSavedAddonDialog({
  accountId,
  accountAuthKey,
  open,
  onOpenChange,
  onSuccess,
  installedAddons = [],
}: InstallSavedAddonDialogProps) {
  const library = useAddonStore(s => s.library)
  const bulkApplySavedAddons = useAddonStore(s => s.bulkApplySavedAddons)
  const loading = useAddonStore(s => s.loading)
  const syncAccount = useAccountStore((state) => state.syncAccount)

  const [selectedSavedAddonIds, setSelectedSavedAddonIds] = useState<Set<string>>(new Set())
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)

  const viewMode = useUIStore(s => s.libraryViewMode)
  const setViewMode = useUIStore(s => s.setLibraryViewMode)

  const [searchTerm, setSearchTerm] = useState('')
  const [tagFilter, setTagFilter] = useState<string>('all')
  const [profileFilter, setProfileFilter] = useState<string>('all')

  const profiles = useProfileStore(s => s.profiles)

  const savedAddons = useMemo(() =>
    Object.values(library).sort((a, b) => a.name.localeCompare(b.name)),
    [library])

  const allTags = useMemo(() => {
    const tags = new Set<string>()
    savedAddons.forEach(addon => addon.tags.forEach(tag => tags.add(tag)))
    return Array.from(tags).sort()
  }, [savedAddons])

  const installedKeys = useMemo(
    () => new Set(installedAddons.map(a => a.transportUrl.replace(/\/$/, ''))),
    [installedAddons])

  const getAddonStatus = (savedAddon: { id: string, installUrl: string }) => {
    // Check if installed by comparing transport URLs (ignoring trailing slashes)
    const isInstalled = installedKeys.has(savedAddon.installUrl.replace(/\/$/, ''))
    const isSelected = selectedSavedAddonIds.has(savedAddon.id)
    return { isInstalled, isSelected }
  }

  const filteredAddons = useMemo(() => {
    return savedAddons.filter(addon => {
      const matchesSearch = addon.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
        (addon.manifest.name || '').toLowerCase().includes(searchTerm.toLowerCase())
      const matchesTag = tagFilter === 'all' || addon.tags.includes(tagFilter)
      const matchesProfile = profileFilter === 'all' || addon.profileId === profileFilter
      return matchesSearch && matchesTag && matchesProfile
    })
  }, [savedAddons, searchTerm, tagFilter, profileFilter])

  const installedSavedCount = useMemo(() => {
    return savedAddons.filter(addon => installedKeys.has(addon.installUrl.replace(/\/$/, ''))).length
  }, [installedKeys, savedAddons])
  const allFilteredSelected = filteredAddons.length > 0 && selectedSavedAddonIds.size === filteredAddons.length


  const toggleSavedAddon = (savedAddonId: string) => {
    setSelectedSavedAddonIds((prev) => toggleSetValue(prev, savedAddonId))
  }

  const selectAll = () => {
    if (selectedSavedAddonIds.size === filteredAddons.length) {
      setSelectedSavedAddonIds(new Set())
    } else {
      setSelectedSavedAddonIds(new Set(filteredAddons.map((a) => a.id)))
    }
  }

  const handleClose = () => {
    if (!loading) {
      if (success) {
        setSelectedSavedAddonIds(new Set())
        setSuccess(false)
      }
      setError(null)
      setNotice(null)
      setSearchTerm('')
      onOpenChange(false)
    }
  }

  const handleInstall = async () => {
    if (selectedSavedAddonIds.size === 0) {
      setError('Select at least one saved addon')
      return
    }

    setError(null)
    setNotice(null)
    setSuccess(false)

    try {
      const accountsToApply = [{ id: accountId, authKey: accountAuthKey }]

      const bulkResult = await bulkApplySavedAddons(
        Array.from(selectedSavedAddonIds),
        accountsToApply
      )


      const stopped = installStopMessage(bulkResult)
      if (stopped) {
        setNotice(stopped)
      } else if (bulkResult.failed === 0) {
        setSuccess(true)
        await syncAccount(accountId)
        if (onSuccess) onSuccess()
        setTimeout(() => handleClose(), 2000)
      } else {
        const firstError = bulkResult.errors[0]?.error
        setError(firstError ? `Install failed: ${firstError}` : `Completed with ${bulkResult.failed} error(s)`)
        setSuccess(false)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to install saved addons')
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="flex max-h-[calc(100dvh-1rem)] flex-col gap-0 overflow-hidden p-0 sm:max-h-[85vh] sm:max-w-5xl">
        <DialogHeader className="p-5 pb-3 pr-12 sm:p-6 sm:pb-3 sm:pr-12">
          <DialogTitle className="text-2xl tracking-tight">Install from Library</DialogTitle>
          <DialogDescription>
            Pick saved addons and deploy them to this account in one pass.
          </DialogDescription>
        </DialogHeader>

        <div className="px-5 pb-3 sm:px-6">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative basis-full sm:basis-auto sm:min-w-[200px] sm:flex-1">
              <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                placeholder="Search saved addons..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="phone-target surface-well h-9 pl-9"
              />
            </div>

            <Select value={tagFilter} onValueChange={setTagFilter}>
              <SelectTrigger className="phone-target h-9 min-w-0 flex-1 basis-[calc(50%-4px)] sm:basis-auto sm:w-auto sm:flex-none sm:min-w-[132px]">
                <div className="flex min-w-0 flex-1 items-center gap-2 text-muted-foreground">
                  <Filter className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate text-left text-foreground">{tagFilter === 'all' ? 'All Tags' : tagFilter}</span>
                </div>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Tags</SelectItem>
                {allTags.map(tag => (
                  <SelectItem key={tag} value={tag}>{tag}</SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select value={profileFilter} onValueChange={setProfileFilter}>
              <SelectTrigger className="phone-target h-9 min-w-0 flex-1 basis-[calc(50%-4px)] sm:basis-auto sm:w-auto sm:flex-none sm:min-w-[148px]">
                <div className="flex min-w-0 flex-1 items-center gap-2 text-muted-foreground">
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate text-left text-foreground">
                    {profileFilter === 'all' ? 'All Profiles' : profiles.find(p => p.id === profileFilter)?.name || 'Unknown'}
                  </span>
                </div>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Profiles</SelectItem>
                {profiles.map(profile => (
                  <SelectItem key={profile.id} value={profile.id}>{profile.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Button
              variant="outline"
              size="sm"
              onClick={selectAll}
              className="phone-target h-9 gap-2 px-3"
              disabled={filteredAddons.length === 0}
            >
              {allFilteredSelected
                ? <X className="h-3.5 w-3.5 shrink-0" />
                : <ListChecks className="h-3.5 w-3.5 shrink-0" />}
              {allFilteredSelected ? "Deselect" : "Select All"}
            </Button>

            <ViewModeToggle value={viewMode} onChange={setViewMode} className="shrink-0" />
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-4 sm:px-6">
          <div className={cn(
            "grid gap-3",
            viewMode === 'grid' ? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3" : "grid-cols-1"
          )}>
              {filteredAddons.length === 0 ? (
                <div data-theme-part="panel" className="surface-card col-span-full rounded-2xl py-14 text-center text-muted-foreground">
                  <Package className="h-12 w-12 mx-auto mb-3 opacity-20" />
                  <p>No saved addons match your filters.</p>
                </div>
              ) : (
                filteredAddons.map((addon) => {
                  const { isInstalled, isSelected } = getAddonStatus(addon)
                  return (
                    <button
                      type="button"
                      key={addon.id}
                      role="checkbox"
                      aria-checked={isSelected}
                      aria-label={addon.name}
                      data-theme-part="addon-card"
                      className={cn(
                        "surface-card surface-hover group relative cursor-pointer text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                        viewMode === 'grid'
                          ? "flex min-h-[112px] flex-col rounded-2xl p-4 sm:min-h-[128px]"
                          : "grid grid-cols-[auto_1fr_auto] items-center gap-4 rounded-2xl p-3",
                        isSelected
                          ? "[--rx-fill:hsl(var(--primary)/0.1)] ring-2 ring-primary/35"
                          : "",
                        isInstalled && !isSelected && "[--rx-fill:hsl(var(--muted)/0.35)]"
                      )}
                      onClick={() => toggleSavedAddon(addon.id)}
                    >
                      {!isInstalled && (
                        <div aria-hidden="true" className={cn(
                          "surface-pill flex items-center justify-center rounded-full z-10 shrink-0",
                          viewMode === 'grid' ? "absolute top-3 right-3 h-6 w-6" : "h-6 w-6",
                          isSelected ? "surface-lit text-primary-foreground [--rx-fill:hsl(var(--primary))]" : "border border-foreground/30 bg-background/50 text-transparent [--rx-fill:hsl(var(--foreground)/0.08)]"
                        )}>
                          {isSelected && <Check className="h-3 w-3" />}
                        </div>
                      )}
                      {isInstalled && viewMode === 'list' && <span aria-hidden="true" className="h-6 w-6 shrink-0" />}

                      <div className={cn("flex min-w-0 flex-1 items-start gap-3", viewMode === 'grid' ? "mb-3 pr-6" : "")}>
                        <AddonIcon
                          name={addon.name}
                          logo={addon.metadata?.customLogo || addon.manifest.logo}
                          alt={addon.name}
                          className={viewMode === 'grid' ? 'h-12 w-12' : 'h-10 w-10'}
                          textClassName="text-sm"
                        />
                        <div className="min-w-0 flex-1">
                          <Tooltip content={addon.name}>
                            <span className="block truncate font-semibold leading-tight tracking-tight">
                              {addon.name}
                            </span>
                          </Tooltip>
                          <span className="mt-1 block truncate text-xs text-muted-foreground">
                            v{addon.manifest.version}
                          </span>
                        </div>
                      </div>

                      <div className={cn(
                        "flex items-center gap-2",
                        viewMode === 'grid' ? "mt-auto justify-between w-full" : "justify-end shrink-0"
                      )}>
                        <div className="flex flex-wrap justify-end gap-1">
                          {(() => { const p = extractAddonParams(addon.installUrl).params; if (!p.tag && !p.variant) return null; return (
                            <span data-theme-part="badge" className="surface-pill inline-flex min-w-0 max-w-[140px] items-center gap-0.5 rounded-full px-1.5 text-[11px] font-medium text-primary [--rx-fill:hsl(var(--primary)/0.1)]">
                              {p.tag ? <Tag className="h-2.5 w-2.5 shrink-0" /> : <Layers className="h-2.5 w-2.5 shrink-0" />}
                              <span className="truncate">{p.tag || p.variant}</span>
                            </span>
                          ) })()}
                          {addon.tags.slice(0, viewMode === 'grid' ? 2 : 3).map(tag => (
                            <AddonTag key={tag} tag={tag} />
                          ))}
                          {addon.tags.length > (viewMode === 'grid' ? 2 : 3) && (
                            <span className="text-xs text-muted-foreground px-1">+{addon.tags.length - (viewMode === 'grid' ? 2 : 3)}</span>
                          )}
                        </div>

                        {isInstalled && (
                          <Badge variant="outline" className="surface-pill h-5 px-1.5 font-normal text-muted-foreground">
                            Installed
                          </Badge>
                        )}
                       </div>
                    </button>
                  )
                })
              )}
          </div>
        </div>

        {(error || notice || success) && (
          <div className="space-y-2 px-5 sm:px-6">
            {error && (
              <div data-theme-tone="status" data-theme-part="panel" className="surface-card flex items-center gap-2 rounded-xl p-3 text-sm text-destructive [--rx-fill:hsl(var(--destructive)/0.1)]">
                <AlertCircle className="h-4 w-4 shrink-0" />
                {error}
              </div>
            )}

            {notice && (
              <div data-theme-tone="status" data-theme-part="panel" className="surface-well flex items-center gap-2 rounded-xl p-3 text-sm text-muted-foreground">
                <AlertCircle className="h-4 w-4 shrink-0" />
                {notice}
              </div>
            )}

            {success && (
              <div data-theme-tone="status" data-theme-part="panel" className="surface-card flex items-center gap-2 rounded-xl p-3 text-sm text-success [--rx-fill:hsl(var(--success)/0.1)]">
                <Check className="h-4 w-4 shrink-0" />
                Installation successful!
              </div>
            )}
          </div>
        )}

        <DialogFooter className="flex flex-col-reverse gap-2 border-t border-border/30 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <p className="tabular-nums text-xs text-muted-foreground">
            <span className={cn(selectedSavedAddonIds.size > 0 && "font-medium text-foreground")}>
              {selectedSavedAddonIds.size} selected
            </span>
            {' · '}{filteredAddons.length} shown · {installedSavedCount} installed
          </p>
          <div className="flex gap-2 sm:shrink-0">
            <Button variant="outline" onClick={handleClose} disabled={loading && !success} ripple={false} className="phone-target flex-1 sm:flex-none">
              {success ? 'Close' : 'Cancel'}
            </Button>
            <Button
              onClick={handleInstall}
              disabled={selectedSavedAddonIds.size === 0 || loading || success}
              className="phone-target flex-1 gap-2 sm:flex-none"
              ripple={false}
            >
              {loading && <Loader2 className="h-4 w-4 animate-spin" />}
              {loading ? 'Installing...' : success ? 'Installed' : 'Install Selected'}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
