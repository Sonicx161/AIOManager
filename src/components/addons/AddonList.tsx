import { getHostnameIdentifier } from '@/lib/addon-identifier'
import { resetRouteScroll } from '@/lib/route-scroll'
import { triggerSync } from '@/lib/sync-trigger'
import { usePageWindow } from '@/lib/use-page-window'
import type { SavedAddonManifestChangeSummary } from '@/types/saved-addon'
import { checkAddonUpdates } from '@/api/addons'
import { HealthStatus } from '@/lib/addon-health'
import { Button } from '@/components/ui/button'
import { OperationProgress, type OperationStatus } from '@/components/ui/operation-progress'
import { weightedPhasePercent } from '@/lib/operation-progress-format'
import { useToast } from '@/hooks/use-toast'
import { useAccounts } from '@/hooks/useAccounts'
import { useAddons } from '@/hooks/useAddons'
import { getLatestAddonVersion, maskEmailLevel, maskNameLevel, isNewerVersion, cn } from '@/lib/utils'
import { AccountSwitcher } from '@/components/common/AccountSwitcher'
import { useAccountStore, getAccountEmail, getStremioAuthKey, hasPlatformConnection } from '@/store/accountStore'
import { pushAddonsToPlatform } from '@/lib/account-compat'
import { buildSavedAddonIndex } from '@/lib/saved-addon-index'
import type { AddonDescriptor } from '@/types/addon'
import { useAddonStore } from '@/store/addonStore'
import { useAuthStore } from '@/store/authStore'
import { useUIStore } from '@/store/uiStore'
import { useFailoverStore } from '@/store/failoverStore'
import { ArrowLeft, GripVertical, Library, Save, Plus, Search, X, Layers, Trash2, ChevronDown, Zap, Check, Shield, EyeOff, Copy, Download, Edit2, LayoutGrid, List, Wand2, ArrowLeftRight } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { AnimatedRefreshIcon, AnimatedUpdateIcon, AnimatedShieldIcon } from '../ui/AnimatedIcons'
import React, { useState, useEffect, useMemo, useCallback, useRef, Suspense } from "react"
import { Input } from '@/components/ui/input'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { AddonCard } from './AddonCard'
import { ResurrectedNotice } from './ResurrectedNotice'
import { ServerAddonReview } from './ServerAddonReview'
import { useProfileOperations } from './useProfileOperations'
import { useAddonFlagOperations } from './useAddonFlagOperations'
import { useAddonHeavyOperations } from './useAddonHeavyOperations'
import { StaggerContainer, StaggerItem } from '@/components/ui/stagger'
import { AccountPickerDialog } from '../accounts/AccountPickerDialog'
import { DeployToAllConfirm } from '@/components/addons/DeployToAllConfirm'
import { createDeployToAllGate, deployToAllTargets, visibleDeployRequest, type DeployRequest } from '@/lib/deploy-to-all'
import type { Account } from '@/types/account'
import { AddonReorderDialog } from './AddonReorderDialog'
import { BulkSaveDialog } from './BulkSaveDialog'
import { AccountAddonDiffDialog } from '@/components/accounts/AccountAddonDiffDialog'
import { BulkUrlReplaceDialog } from '@/components/saved-addons/BulkUrlReplaceDialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { lazyChunk } from '@/lib/lazy-chunk'
import { useEverTrue } from '@/hooks/useEverTrue'

// The library install picker only opens on demand.
const InstallSavedAddonDialog = lazyChunk(() => import('./InstallSavedAddonDialog').then(m => ({ default: m.InstallSavedAddonDialog })))
const FailoverManager = React.lazy(() =>
  import('@/components/accounts/FailoverManager').then((m) => ({ default: m.FailoverManager }))
)
type FailoverView = import('@/components/accounts/FailoverManager').FailoverView
const ConnectionManager = React.lazy(() =>
  import('@/components/providers/ConnectionManager').then((m) => ({ default: m.ConnectionManager }))
)
const preloadConnectionManager = () => { void import('@/components/providers/ConnectionManager') }

import { EmptyState } from '@/components/common/EmptyState'
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog'
import { AddonChangelog } from '@/components/accounts/AddonChangelog'
import { FloatingActionBar } from '@/components/ui/floating-action-bar'
import { Tooltip } from '@/components/ui/tooltip'
import { ToolbarShell } from '@/components/ui/toolbar-shell'
import { AccountSetupCreateDialog } from '@/components/accounts/AccountSetupCreateDialog'
import { SYNCED_SETTINGS_EVENT } from '@/lib/synced-settings'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'

interface WindowedGridProps {
  count: number
  columns: number
  estimateRowHeight: number
  gap?: number
  getKey?: (index: number) => string
  keepIndex?: number
  renderCell: (index: number) => React.ReactNode
}

/** Row-windowed grid: only the rows near the viewport are mounted. */
function WindowedGrid({ count, columns, estimateRowHeight, gap = 16, getKey, keepIndex, renderCell }: WindowedGridProps) {
  const rowCount = Math.ceil(count / Math.max(1, columns))
  const estimateSize = useCallback(() => estimateRowHeight, [estimateRowHeight])
  const itemKey = useCallback((index: number) => (getKey ? getKey(index) : String(index)), [getKey])
  const keepRow = keepIndex != null && keepIndex >= 0 ? Math.floor(keepIndex / Math.max(1, columns)) : -1
  const { listRef, virtualizer } = usePageWindow({ count: rowCount, estimateSize, getItemKey: itemKey, keepIndex: keepRow })
  const scrollMargin = virtualizer.options.scrollMargin
  return (
    <div ref={listRef} style={{ position: 'relative', height: virtualizer.getTotalSize() }}>
      {virtualizer.getVirtualItems().map((row) => (
        <div
          key={row.key}
          data-index={row.index}
          ref={virtualizer.measureElement}
          style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${row.start - scrollMargin}px)`, paddingBottom: gap }}
        >
          <div style={{ display: 'grid', gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gap }}>
            {Array.from({ length: Math.max(0, Math.min(columns, count - row.index * columns)) }, (_, column) => (
              <div key={column} className="min-w-0">{renderCell(row.index * columns + column)}</div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

interface AddonListProps {
  accountId: string
}

export function AddonList({ accountId }: AddonListProps) {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const { accounts } = useAccounts()
  const account = accounts.find((acc) => acc.id === accountId)
  const { addons, removeAddonByIndex } = useAddons(accountId)
  const openAddAddonDialog = useUIStore((state) => state.openAddAddonDialog)
  const addonListView = useUIStore((state) => state.addonListView)
  const setAddonListView = useUIStore((state) => state.setAddonListView)
  const [isDesktopAddonListViewport, setIsDesktopAddonListViewport] = useState(() => {
    if (typeof window === 'undefined') return true
    return window.matchMedia('(min-width: 768px)').matches
  })
  const [isLargeAddonListViewport, setIsLargeAddonListViewport] = useState(() => {
    if (typeof window === 'undefined') return true
    return window.matchMedia('(min-width: 1024px)').matches
  })
  const effectiveAddonListView = addonListView === 'list' && isDesktopAddonListViewport ? 'list' : 'grid'
  const checkRules = useFailoverStore((state) => state.checkRules)
  const pullServerState = useFailoverStore((state) => state.pullServerState)
  const encryptionKey = useAuthStore((state) => state.encryptionKey)
  const syncAccount = useAccountStore(state => state.syncAccount)
  const { toast } = useToast()
  const {
    profileToDelete,
    setProfileToDelete,
    profileToEdit,
    setProfileToEdit,
    profileEditName,
    setProfileEditName,
    profileEditLoading,
    isCreateProfileOpen,
    setIsCreateProfileOpen,
    handleSwitchProfile,
    handleDeleteProfile,
    handleSaveProfile,
    handleCreateProfileConfirm,
  } = useProfileOperations(accountId)

  const failoverRules = useFailoverStore(
    useShallow((state) => state.rules.filter(r => r.accountId === accountId))
  )

  const linkedRuleMap = useMemo(() => {
    const map = new Map<string, typeof failoverRules[number]>()
    for (const r of failoverRules) {
      for (let i = 1; i < r.priorityChain.length; i++) {
        map.set(r.priorityChain[i].toLowerCase(), r)
      }
    }
    return map
  }, [failoverRules])

  const primaryRuleMap = useMemo(() => {
    const map = new Map<string, typeof failoverRules[number]>()
    for (const r of failoverRules) {
      if (r.priorityChain[0]) {
        map.set(r.priorityChain[0].toLowerCase(), r)
      }
    }
    return map
  }, [failoverRules])

  const addonUrlMap = useMemo(() => {
    const map = new Map<string, typeof addons[number]>()
    for (const a of addons) {
      map.set(a.transportUrl.toLowerCase(), a)
    }
    return map
  }, [addons])

  const [reorderDialogOpen, setReorderDialogOpen] = useState(false)
  const [installFromLibraryOpen, setInstallFromLibraryOpen] = useState(false)
  const installDialogMounted = useEverTrue(installFromLibraryOpen)

  const [bulkSaveOpen, setBulkSaveOpen] = useState(false)
  const [showAccountDiff, setShowAccountDiff] = useState(false)
  const [bulkUrlReplaceOpen, setBulkUrlReplaceOpen] = useState(false)

  const tabParam = searchParams.get('tab')
  const validTabs = ['addons', 'failover', 'failover-history', 'failover-webhooks', 'changelog', 'connections'] as const
  type AccountTab = typeof validTabs[number]
  const activeTab: AccountTab = validTabs.includes(tabParam as AccountTab) ? tabParam as AccountTab : 'addons'
  const activeAccountTab = activeTab === 'failover-history' || activeTab === 'failover-webhooks' ? 'failover' : activeTab
  const failoverViewByTab: Record<Extract<AccountTab, 'failover' | 'failover-history' | 'failover-webhooks'>, FailoverView> = {
    failover: 'rules',
    'failover-history': 'history',
    'failover-webhooks': 'webhooks',
  }
  const failoverTabByView: Record<FailoverView, AccountTab> = {
    rules: 'failover',
    history: 'failover-history',
    webhooks: 'failover-webhooks',
  }

  const handleTabChange = (val: string) => {
    // Focus and pointer events can arrive before the router renders the new tab.
    const currentTab = new URLSearchParams(window.location.search).get('tab') || 'addons'
    if (val === currentTab || !validTabs.includes(val as AccountTab)) return
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous)
      next.set('tab', val)
      return next
    }, { preventScrollReset: true })
    // Search-param-only tab switch bypasses RouteScrollReset: open at the top.
    resetRouteScroll()
  }

  const handleFailoverViewChange = (view: FailoverView) => {
    handleTabChange(failoverTabByView[view])
  }

  const [selectedAddonUrls, setSelectedAddonUrls] = useState<Set<string>>(new Set())
  const [isSelectionMode, setIsSelectionMode] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('')
  const [hideDisabled, setHideDisabled] = useState(() => {
    try { return localStorage.getItem('aioman:hide-disabled-addons') === 'true' } catch { return false }
  })
  const searchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const handleSyncedSettings = (event: Event) => {
      const value = (event as CustomEvent<{ hideDisabledAddons?: boolean }>).detail?.hideDisabledAddons
      if (typeof value === 'boolean') setHideDisabled(value)
    }

    window.addEventListener(SYNCED_SETTINGS_EVENT, handleSyncedSettings)
    return () => window.removeEventListener(SYNCED_SETTINGS_EVENT, handleSyncedSettings)
  }, [])

  const handleSearchChange = (val: string) => {
    setSearchQuery(val)
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current)
    searchTimeoutRef.current = setTimeout(() => {
      setDebouncedSearchQuery(val)
    }, 150)
  }

  const toggleHideDisabled = () => {
    setHideDisabled(v => {
      const next = !v
      try {
        localStorage.setItem('aioman:hide-disabled-addons', String(next))
        triggerSync()
      } catch (e) { /* localStorage unavailable */ }
      return next
    })
  }

  const toggleAddonSelection = useCallback((addonUrl: string) => {
    setSelectedAddonUrls((prev) => {
      const newSet = new Set(prev)
      if (newSet.has(addonUrl)) {
        newSet.delete(addonUrl)
      } else {
        newSet.add(addonUrl)
      }
      return newSet
    })
  }, [])

  const handleAddonLongPress = useCallback((id: string) => {
    setIsSelectionMode(true)
    toggleAddonSelection(id)
  }, [toggleAddonSelection])

  const toggleSelectionMode = () => {
    setIsSelectionMode(!isSelectionMode)
    if (isSelectionMode) {
      setSelectedAddonUrls(new Set())
    }
  }


  // Sync first, then reconcile Autopilot so a fresh Stremio pull cannot
  // re-enable backup addons after the server says a different URL is active.
  // lastSync is read via getState() so background syncs of the open account do not re-run this effect.
  useEffect(() => {
    if (!accountId || !encryptionKey) return

    let cancelled = false
    const reconcile = async () => {
      const lastSyncValue = useAccountStore.getState().accounts.find(acc => acc.id === accountId)?.lastSync
      const lastSync = lastSyncValue ? new Date(lastSyncValue).getTime() : 0
      const isStale = Date.now() - lastSync > 2 * 60 * 1000
      if (isStale) {
        await syncAccount(accountId, false)
      }
      if (!cancelled) {
        await pullServerState()
      }
    }

    reconcile().catch((error) => {
      if (import.meta.env.DEV) console.warn('[AddonList] Autopilot reconciliation failed:', error)
    })

    return () => {
      cancelled = true
    }
  }, [accountId, syncAccount, encryptionKey, pullServerState])

  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [showClearAllConfirm, setShowClearAllConfirm] = useState(false)
  const [protectedInSelection, setProtectedInSelection] = useState(0)

  const [deleteConfirmationNames, setDeleteConfirmationNames] = useState<string[]>([])

  const handleBulkDeleteClick = () => {
    if (selectedAddonUrls.size === 0) return

    const protectedCount = addons.filter((addon, index) => {
      const compositeId = `${addon.transportUrl}::${index}`
      return selectedAddonUrls.has(compositeId) && addon.flags?.protected
    }).length

    setProtectedInSelection(protectedCount)
    const names = filteredAddons.filter((addon) => {
      const originalIndex = addonIndexMap.get(addon)
      if (originalIndex === undefined) return false
      return selectedAddonUrls.has(`${addon.transportUrl}::${originalIndex}`)
    }).map(a => a.manifest.name || a.manifest.id || 'Unknown').slice(0, 10)
    setDeleteConfirmationNames(names)
    setShowDeleteConfirm(true)
  }

  const handleBulkDeleteConfirm = async () => {
    if (selectedAddonUrls.size === 0 || !account) return

    try {
      setUpdatingAll(true)

      const updatedAddons = addons.filter((_, index) => {
        const compositeId = `${addons[index].transportUrl}::${index}`
        return !selectedAddonUrls.has(compositeId)
      })
      const removedUrls = addons
        .filter((_, index) => selectedAddonUrls.has(`${addons[index].transportUrl}::${index}`))
        .map(a => a.transportUrl)

      await useAccountStore.getState().bulkDeleteAddons(accountId, updatedAddons, removedUrls)

      toast({ title: 'Addons Deleted', description: `Successfully deleted selected addons.` })
      setIsSelectionMode(false)
      setSelectedAddonUrls(new Set())
      setShowDeleteConfirm(false)
      await syncAccount(accountId, true, 'user')
    } catch (e) {
      const msg = (e as Error)?.message || ''
      if (msg.includes('Anti-wipe guard')) {
        toast({ variant: 'destructive', title: 'Cannot Delete All Addons', description: 'Anti-wipe protection prevents removing every addon. Keep at least one installed to protect your addon collection.' })
      } else {
        toast({ variant: 'destructive', title: 'Delete Failed', description: 'Could not delete selected addons.' })
      }
    } finally {
      setUpdatingAll(false)
    }
  }

  const handleClearAllAddons = useCallback(async () => {
    if (!account) return
    if (account?.addons?.length === 0) return
    if (!hasPlatformConnection(account)) {
      toast({ variant: 'destructive', title: 'Not available', description: 'Clear All Addons requires a platform connection.' })
      setShowClearAllConfirm(false)
      return
    }
    try {
      setUpdatingAll(true)
      await pushAddonsToPlatform(account, [], account.id, {
        allowCollectionShrink: true,
        previousCollection: account.addons,
      })
      await useAccountStore.getState().reorderAddons(account.id, [], { explicitInstallUrls: [] })
      toast({ title: 'All Addons Cleared', description: `Removed ${account.addons.length} addons from ${account.name}.` })
      setShowClearAllConfirm(false)
      await syncAccount(account.id)
    } catch (e) {
      toast({ variant: 'destructive', title: 'Clear Failed', description: (e as Error)?.message || 'Could not clear addons.' })
      setShowClearAllConfirm(false)
    } finally {
      setUpdatingAll(false)
    }
  }, [account, syncAccount, toast])

  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [refreshProgress, setRefreshProgress] = useState<{ status: OperationStatus; current: number; total: number; percent?: number; label: string; detail?: string }>({ status: 'idle', current: 0, total: 0, label: '' })
  const [healthStatus, setHealthStatus] = useState<Record<string, HealthStatus>>({})
  const latestVersions = useAddonStore((state) => state.latestVersions)
  const manifestChangeHints = useAddonStore((state) => state.manifestChangeHints)
  const library = useAddonStore(useShallow((state) => state.library))
  const accountAuthKey = useMemo(() => (account ? getStremioAuthKey(account) : ''), [account])
  const isSavedAddon = useMemo(() => buildSavedAddonIndex(Object.values(library)), [library])
  const installedKeys = useMemo(() => {
    const keys = new Set<string>()
    for (const saved of Object.values(library)) {
      keys.add(`${saved.manifest.id}::${saved.installUrl}`)
    }
    return keys
  }, [library])
  const updateLatestVersions = useAccountStore((state) => state.updateLatestVersions)
  const [updatingAll, setUpdatingAll] = useState(false)
  const [showBulkAccountPicker, setShowBulkAccountPicker] = useState(false)
  const [isBulkActionLoading, setIsBulkActionLoading] = useState(false)

  const addonIndexMap = useMemo(() => {
    const map = new Map<AddonDescriptor, number>()
    addons.forEach((addon, i) => map.set(addon, i))
    return map
  }, [addons])

  const filteredAddons = useMemo(() => {
    let result = addons
    if (hideDisabled) result = result.filter(a => a.flags?.enabled !== false)
    if (!debouncedSearchQuery.trim()) {
      return result
    }
    const query = debouncedSearchQuery.toLowerCase()
    return result.filter((addon) =>
      addon.manifest.name?.toLowerCase().includes(query) ||
      addon.manifest.id?.toLowerCase().includes(query) ||
      addon.manifest.description?.toLowerCase().includes(query) ||
      addon.transportUrl?.toLowerCase().includes(query)
    )
  }, [addons, debouncedSearchQuery, hideDisabled])

  const addonColumns = effectiveAddonListView === 'list' ? 1 : isLargeAddonListViewport ? 3 : isDesktopAddonListViewport ? 2 : 1
  // Duplicate manifest URLs are legal, so identity pairs the URL with its
  // stable position: the same pair keys selection, focus and row measurement.
  const addonIdentity = useCallback(
    (addon: typeof filteredAddons[number]) => `${addon.transportUrl}::${addonIndexMap.get(addon) ?? 0}`,
    [addonIndexMap],
  )
  const [focusedAddonKey, setFocusedAddonKey] = useState<string | null>(null)
  const focusedAddonIndex = focusedAddonKey ? filteredAddons.findIndex((addon) => addonIdentity(addon) === focusedAddonKey) : -1
  const addonRowKey = useCallback((index: number) => {
    const first = filteredAddons[index * addonColumns]
    return first ? `${addonIdentity(first)}::${addonColumns}` : `row-${index}`
  }, [filteredAddons, addonColumns, addonIdentity])

  const selectAllAddons = useCallback(() => {
    const newSelected = new Set<string>()
    filteredAddons.forEach(addon => {
      const originalIndex = addonIndexMap.get(addon)
      if (originalIndex !== undefined) {
        newSelected.add(`${addon.transportUrl}::${originalIndex}`)
      }
    })
    setSelectedAddonUrls(newSelected)
  }, [filteredAddons, addonIndexMap])

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const el = document.activeElement as HTMLElement
      const isInput = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
      if (e.key === 'Escape' && isSelectionMode && !e.defaultPrevented) {
        setIsSelectionMode(false)
        setSelectedAddonUrls(new Set())
      }

      if ((e.key === 's' || e.key === 'S') && isSelectionMode && selectedAddonUrls.size > 0 && !bulkSaveOpen && !isInput) {
        setBulkSaveOpen(true)
      }

      // Typing in an input wins — Ctrl/Cmd+A there is text select-all.
      if ((e.key === 'a' || e.key === 'A') && (e.ctrlKey || e.metaKey) && isSelectionMode && !isInput) {
        e.preventDefault()
        selectAllAddons()
      }

      if (e.key === '/' && !isSelectionMode && !isInput && !e.ctrlKey && !e.metaKey && !e.altKey && !document.querySelector('[role="dialog"][data-state="open"]')) {
        e.preventDefault()
        searchInputRef.current?.focus()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isSelectionMode, selectedAddonUrls, bulkSaveOpen, filteredAddons, selectAllAddons])

  const updatesAvailable = useMemo(() => addons.filter((addon) => {
    const latest = getLatestAddonVersion(latestVersions, addon)
    return latest && isNewerVersion(addon.manifest.version, latest)
  }), [addons, latestVersions])

  const handleCheckUpdates = useCallback(async () => {
    if (checkingUpdates) return
    if (!account) return

    setCheckingUpdates(true)

    const platforms: string[] = []
    if (getStremioAuthKey(account)) platforms.push('Stremio')
    for (const conn of account.connections || []) {
        if (!conn.enabled) continue
        if (conn.platform === 'nuvio' && !platforms.includes('Nuvio')) platforms.push('Nuvio')
        else if ((conn.connectionType === 'hydra-outbound' || conn.platform === 'hydra') && !platforms.includes('Hydra')) platforms.push('Hydra')
    }
    const platformText = platforms.length > 0 ? platforms.join(', ') : 'Stremio'

    setRefreshProgress({ status: 'running', current: 0, total: 3, percent: 0, label: 'Syncing addon list', detail: `Pulling from ${platformText}...` })
    try {
      // Refresh is a force-read plus the same user push as Sync: additive merge, nothing removed by the read.
      await syncAccount(accountId, true, 'user')
      setRefreshProgress({ status: 'running', current: 1, total: 3, percent: weightedPhasePercent(1, 0, 0, 3), label: 'Syncing server state', detail: 'Checking failover rules and connection health...' })

      await pullServerState()
      await checkRules()
      setRefreshProgress({ status: 'running', current: 2, total: 3, percent: weightedPhasePercent(2, 0, addons.length, 3), label: 'Checking for updates', detail: `Scanning ${addons.length} addons...` })

      const updateInfoList = await checkAddonUpdates(addons, accountId, (current, total) => {
        setRefreshProgress(prev => ({ ...prev, current: 2, total: 3, percent: weightedPhasePercent(2, current, total, 3), label: 'Checking for updates', detail: `${current} of ${total} addons checked` }))
      })
      const versions: Record<string, string> = {}
      const health: Record<string, HealthStatus> = {}
      const hints: Record<string, SavedAddonManifestChangeSummary> = {}

      updateInfoList.forEach((info) => {
        versions[info.versionKey] = info.latestVersion
        versions[info.addonId] = info.latestVersion
        health[info.addonId] = info.health
        if (info.hasManifestShapeChange && info.manifestChanges) {
          hints[info.versionKey] = info.manifestChanges
          hints[info.addonId] = info.manifestChanges
        }
      })
      updateLatestVersions(versions)
      useAddonStore.getState().updateManifestChangeHints(hints)
      setHealthStatus(prev => ({ ...prev, ...health }))

      const updatesCount = updateInfoList.filter((info) => info.hasUpdate).length
      const offlineCount = updateInfoList.filter((info) => !info.health.isOnline).length

      let description = ''
      if (updatesCount > 0) {
        description = `${updatesCount} addon${updatesCount !== 1 ? 's have' : ' has'} updates available`
      } else {
        description = 'All addons are up to date'
      }
      if (offlineCount > 0) {
        description += `. ${offlineCount} addon${offlineCount !== 1 ? 's are' : ' is'} offline`
      }

      toast({
        title: 'Refresh Complete',
        description,
      })
      setRefreshProgress({ status: 'complete', current: 3, total: 3, percent: 100, label: 'Refresh complete', detail: description })
      setTimeout(() => setRefreshProgress({ status: 'idle', current: 0, total: 0, percent: undefined, label: '' }), 3000)
    } catch (error) {
      setRefreshProgress({ status: 'error', current: 0, total: 0, percent: undefined, label: 'Refresh failed', detail: 'Failed to refresh addons' })
      setTimeout(() => setRefreshProgress({ status: 'idle', current: 0, total: 0, percent: undefined, label: '' }), 5000)
      toast({
        title: 'Refresh Failed',
        description: 'Failed to refresh addons',
        variant: 'destructive',
      })
    } finally {
      setCheckingUpdates(false)
    }
  }, [account, addons, toast, updateLatestVersions, syncAccount, accountId, checkRules, pullServerState, checkingUpdates])

  const {
    handleUpdateAddon,
    handleProtectAll,
    handleUnprotectAll,
    handleHideConfigureAll,
    handleShowConfigureAll,
    handleEnableAll,
    handleDisableAll,
    handleProtectSelected,
    handleUnprotectSelected,
    handleHideConfigureSelected,
    handleShowConfigureSelected,
    handleBulkEnable,
    handleBulkDisable,
  } = useAddonFlagOperations({ accountId, account, addons, selectedAddonUrls, setSelectedAddonUrls, setIsSelectionMode })

  const searchInputRef = useRef<HTMLInputElement>(null)

  const updateAddonRef = useRef(handleUpdateAddon)
  updateAddonRef.current = handleUpdateAddon
  const stableUpdateAddon = useCallback(
    (accId: string, transportUrl: string) => updateAddonRef.current(accId, transportUrl),
    []
  )
  const handleRemoveAddon = useCallback(
    (accId: string, transportUrl: string, index?: number) => removeAddonByIndex(accId, index ?? 0, transportUrl),
    [removeAddonByIndex]
  )

  const {
    handleCreateRule,
    handleUpdateAll,
    handleReinstallSelected,
    handleReinstallAll,
    handleBulkCloneToAccounts,
    handleBulkDeployToAll,
  } = useAddonHeavyOperations({ accountId, account, addons, updatesAvailable, selectedAddonUrls, setSearchParams, setUpdatingAll, setRefreshProgress, setIsSelectionMode, setSelectedAddonUrls, setIsBulkActionLoading, setShowBulkAccountPicker })

  const isPrivacyModeEnabled = useUIStore((state) => state.isPrivacyModeEnabled)
  const privacyLevelNames = useUIStore((state) => state.privacyLevelNames)
  const selectedAddons = useMemo(() => {
    return addons.filter((_, index) => selectedAddonUrls.has(`${addons[index].transportUrl}::${index}`))
  }, [addons, selectedAddonUrls])
  const [bulkDeployRequest, setBulkDeployRequest] = useState<DeployRequest<Account, { urls: string[]; label: string }> | null>(null)
  const shownBulkDeploy = visibleDeployRequest(bulkDeployRequest, accountId)
  const [bulkDeployGate] = useState(() => createDeployToAllGate<Account, { urls: string[]; label: string }>())
  useEffect(() => () => {
    bulkDeployGate.cancel()
    setBulkDeployRequest(null)
  }, [accountId, bulkDeployGate])
  const openBulkDeployToAll = () => {
    if (selectedAddons.length === 0) return
    const targets = deployToAllTargets(accounts, accountId)
    if (targets.length === 0) {
      toast({ title: 'No other accounts', description: 'You need at least one other account to deploy to.' })
      return
    }
    const only = selectedAddons.length === 1 ? selectedAddons[0] : null
    const label = only ? (only.metadata?.customName || only.manifest.name || getHostnameIdentifier(only.transportUrl)) : `${selectedAddons.length} addons`
    setBulkDeployRequest(bulkDeployGate.request(accountId, targets, { urls: selectedAddons.map(addon => addon.transportUrl), label }))
  }

  useEffect(() => {
    if (typeof window === 'undefined') return

    const desktopQuery = window.matchMedia('(min-width: 768px)')
    const largeQuery = window.matchMedia('(min-width: 1024px)')
    const handleViewportChange = () => {
      setIsDesktopAddonListViewport(desktopQuery.matches)
      setIsLargeAddonListViewport(largeQuery.matches)
    }

    handleViewportChange()
    desktopQuery.addEventListener('change', handleViewportChange)
    largeQuery.addEventListener('change', handleViewportChange)

    return () => {
      desktopQuery.removeEventListener('change', handleViewportChange)
      largeQuery.removeEventListener('change', handleViewportChange)
    }
  }, [])

  if (!account) {
    return (
      <div className="text-center py-12">
        <p className="text-muted-foreground">Account not found</p>
        <Button variant="ghost" size="icon" onClick={() => navigate('/')} className="mt-4">
          <ArrowLeft className="h-4 w-4" />
        </Button>
      </div>
    )
  }

  const privacyLevel = isPrivacyModeEnabled ? privacyLevelNames : 0
  const displayName = account.name.includes('@')
    ? maskEmailLevel(account.name, privacyLevel)
    : maskNameLevel(account.name, privacyLevel)
  const activeProfileName = account.activeProfileId
    ? (account.profiles?.find(p => p.id === account.activeProfileId)?.name || 'Setup')
    : 'Main Setup'
  const allEnabled = selectedAddons.length > 0 && selectedAddons.every(a => a.flags?.enabled !== false)
  const allProtected = selectedAddons.length > 0 && selectedAddons.every(a => a.flags?.protected)
  const allHideConfigure = selectedAddons.length > 0 && selectedAddons.every(a => a.metadata?.hideConfigure)

  const currentIndex = accounts.findIndex(a => a.id === accountId)
  const prevAccount = accounts.length > 1 ? (currentIndex > 0 ? accounts[currentIndex - 1] : accounts[accounts.length - 1]) : null
  const nextAccount = accounts.length > 1 ? (currentIndex < accounts.length - 1 ? accounts[currentIndex + 1] : accounts[0]) : null

  return (
    <div className="space-y-4">
      <Tabs value={activeAccountTab} onValueChange={handleTabChange} className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1 max-sm:items-start">
          {/* Back docks with the tabs in one pill on desktop; on phone the
              shell melts away so back joins the capsule row above the tabs. */}
          <div className="surface-well order-1 inline-flex items-center gap-0.5 rounded-[14px] p-[3px] max-sm:contents">
            <Tooltip content="Back to accounts" side="bottom">
              <button
                type="button"
                onClick={() => navigate('/')}
                aria-label="Back to accounts"
                className="phone-target phone-target-square order-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground max-sm:order-1 max-sm:surface-well"
              >
                <ArrowLeft className="h-4 w-4" />
              </button>
            </Tooltip>
            <span className="order-2 mx-1 h-4 w-px shrink-0 bg-border/50 max-sm:hidden" aria-hidden="true" />
            {/* Tabs use py-1 here so both header pills are 38px tall. */}
            <TabsList bare className="order-3 max-sm:w-full max-sm:surface-well max-sm:rounded-2xl max-sm:p-1">
              <TabsTrigger value="addons" className="relative py-1">
                Installed Addons
                {addons.length > 0 && (
                  <span data-theme-part="badge" className="ml-2 flex h-5 min-w-5 items-center justify-center rounded-md bg-muted px-1.5 text-xs font-semibold text-muted-foreground max-sm:ml-1 max-sm:px-1">
                    {addons.length}
                  </span>
                )}
              </TabsTrigger>
              <TabsTrigger value="failover" className="py-1">
                Autopilot
              </TabsTrigger>
              <TabsTrigger value="changelog" className="py-1">
                Changelog
              </TabsTrigger>
              <TabsTrigger value="connections" className="py-1" onPointerEnter={preloadConnectionManager} onFocus={preloadConnectionManager}>
                Connections
              </TabsTrigger>
            </TabsList>
          </div>

          <div data-account-switcher-pill className="surface-well order-2 inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 rounded-full p-1 max-sm:flex-1 max-sm:rounded-3xl max-sm:p-0.5 max-sm:gap-0.5">
            <AccountSwitcher
              mode="pagination"
              flush
              accounts={accounts}
              selectedId={accountId}
              onSelect={(id) => navigate(`/account/${id}?tab=${activeTab}`)}
              onPrev={() => prevAccount && navigate(`/account/${prevAccount?.id}?tab=${activeTab}`)}
              onNext={() => nextAccount && navigate(`/account/${nextAccount?.id}?tab=${activeTab}`)}
              prevLabel={prevAccount ? `Previous: ${prevAccount.name || getAccountEmail(prevAccount)}` : undefined}
              nextLabel={nextAccount ? `Next: ${nextAccount.name || getAccountEmail(nextAccount)}` : undefined}
              middle={(
                <DropdownMenu className="min-w-0 max-sm:flex-1">
                    <DropdownMenuTrigger asChild>
                      <button type="button" aria-label={`Active setup: ${activeProfileName}`} className="surface-raised phone-target inline-flex h-7 min-w-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-xs font-medium text-foreground transition-[filter,background-color] hover:brightness-110 data-[state=open]:surface-raised max-sm:w-full max-sm:min-w-0 max-sm:flex-1 max-sm:px-2 max-sm:gap-1">
                        <Layers className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 max-w-[130px] truncate text-xs font-medium text-foreground max-sm:max-w-none max-sm:flex-1 max-sm:text-left">{activeProfileName}</span>
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-72 max-w-[calc(100vw-2rem)]">
                      <div className="border-b border-border/40 px-3 py-3">
                        <p className="text-xs font-semibold">Setups · Addons + Autopilot rules</p>
                        <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">One active setup for this local account. Switching changes its addons and activates that setup’s Autopilot rules.</p>
                      </div>
                      <DropdownMenuItem
                        className="gap-2"
                        onClick={() => handleSwitchProfile('default')}
                        disabled={!account.activeProfileId}
                      >
                        <Layers className="h-4 w-4 text-muted-foreground shrink-0" />
                        <span className={!account.activeProfileId ? 'font-semibold' : ''}>{'Main Setup'}</span>
                        {!account.activeProfileId && <Check className="ml-auto h-4 w-4 text-primary" />}
                      </DropdownMenuItem>
                      {(account.profiles || []).filter(p => p.id !== 'default').map(p => (
                        <div key={p.id} className="group relative">
                          <DropdownMenuItem
                            className="gap-2 pr-20 group-hover:bg-accent group-hover:text-accent-foreground"
                            onClick={() => handleSwitchProfile(p.id)}
                            disabled={account.activeProfileId === p.id}
                          >
                            <Layers className="h-4 w-4 text-muted-foreground shrink-0" />
                            <span className={`truncate flex-1 text-left ${account.activeProfileId === p.id ? 'font-semibold' : ''}`}>{p.name}</span>
                            {account.activeProfileId === p.id && <Check className="h-4 w-4 text-primary shrink-0" />}
                          </DropdownMenuItem>
                          <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-0.5 opacity-50 group-hover:opacity-100 transition-opacity sm:opacity-60">
                            <Tooltip content={`Rename ${p.name}`} side="top">
                              <DropdownMenuItem
                                className="h-7 w-7 p-0 flex items-center justify-center text-muted-foreground hover:text-foreground rounded hover:bg-muted transition-colors"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setProfileEditName(p.name);
                                  setProfileToEdit({ id: p.id, name: p.name });
                                }}
                                aria-label={`Rename ${p.name}`}
                              >
                                <Edit2 className="h-3.5 w-3.5" />
                              </DropdownMenuItem>
                            </Tooltip>
                            <Tooltip content={`Delete ${p.name}`} side="top">
                              <DropdownMenuItem
                                className="h-7 w-7 p-0 flex items-center justify-center text-muted-foreground hover:text-destructive hover:bg-destructive/10 rounded transition-colors"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setProfileToDelete({ id: p.id, name: p.name });
                                }}
                                aria-label={`Delete ${p.name}`}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </DropdownMenuItem>
                            </Tooltip>
                          </div>
                        </div>
                      ))}
                      <DropdownMenuItem
                        onClick={() => {
                          setIsCreateProfileOpen(true);
                        }}
                        className="gap-2 text-primary focus:text-primary"
                      >
                        <Plus className="h-4 w-4 shrink-0" />
                        Create setup
                      </DropdownMenuItem>
                      <div className="border-t border-border/40 px-3 py-2.5 text-[11px] leading-relaxed text-muted-foreground">Need a separate person or Nuvio profile? Open Connections to manage its login and local account.</div>
                    </DropdownMenuContent>
                  </DropdownMenu>
              )}
            />
            {updatesAvailable.length > 0 && (
              <span data-theme-part="badge" title={`${updatesAvailable.length} update${updatesAvailable.length !== 1 ? 's' : ''} available`} className="ml-0.5 shrink-0 rounded-full bg-primary/12 px-1.5 py-0.5 text-[11px] font-semibold text-primary">
                <span className="sr-only">{updatesAvailable.length} updates available</span>
                <span aria-hidden="true">{updatesAvailable.length}</span>
              </span>
            )}
          </div>
        </div>


        <TabsContent value="addons" animated={false} className="space-y-4">
          <ResurrectedNotice accountId={accountId} />
          <ServerAddonReview accountId={accountId} />
          <ToolbarShell contentClassName="gap-2 sm:gap-3">
            {/* Search + view toggle - grouped so they never wrap apart */}
            <div className="flex w-full items-center gap-2 sm:w-auto sm:flex-none">
              <div className="relative flex-1 min-w-0 sm:min-w-[180px] sm:max-w-sm">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                <Input
                  ref={searchInputRef}
                  type="text"
                  placeholder="Search addons..."
                  className="phone-target text-ellipsis pl-9 pr-9 h-8 text-xs w-full surface-well border border-border/40 focus:bg-muted/40 transition-colors"
                  value={searchQuery}
                  onChange={(e) => handleSearchChange(e.target.value)}
                  data-search-focus
                  disabled={addons.length === 0}
                />
                {searchQuery && (
                  <button
                    data-theme-part="button"
                    onClick={() => handleSearchChange('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 hover:bg-accent rounded-full transition-colors"
                  >
                    <X className="h-3.5 w-3.5 text-muted-foreground" />
                  </button>
                )}
              </div>
              <div data-theme-part="tabs-list" className="surface-well hidden items-center rounded-full p-0.5 gap-0.5 shrink-0 md:flex">
                <Button variant="ghost" size="sm" data-theme-part="tab" data-state={addonListView === 'grid' ? 'active' : 'inactive'} className={`h-8 w-8 rounded-full p-0 max-md:min-h-11 max-md:min-w-11 ${addonListView === 'grid' ? 'surface-raised text-foreground' : 'text-muted-foreground hover:text-foreground'}`} onClick={() => setAddonListView('grid')} aria-label="Grid view">
                  <LayoutGrid className="h-3.5 w-3.5" />
                </Button>
                <Button variant="ghost" size="sm" data-theme-part="tab" data-state={addonListView === 'list' ? 'active' : 'inactive'} className={`h-8 w-8 rounded-full p-0 max-md:min-h-11 max-md:min-w-11 ${addonListView === 'list' ? 'surface-raised text-foreground' : 'text-muted-foreground hover:text-foreground'}`} onClick={() => setAddonListView('list')} aria-label="List view">
                  <List className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>

            <div className="flex w-full flex-wrap items-center gap-2 max-sm:paired-actions sm:ml-auto sm:w-auto sm:justify-end">

              {!isSelectionMode && (
                <>
                  <Tooltip content="Refresh addon list" side="bottom">
                    <Button
                      onClick={handleCheckUpdates}
                      disabled={addons.length === 0 || checkingUpdates}
                      size="sm"
                      variant="outline"
                      className="phone-target w-full shrink-0 gap-1.5 h-8 text-xs font-medium sm:w-auto"
                    >
                      <AnimatedRefreshIcon className="h-3.5 w-3.5" isAnimating={checkingUpdates} />
                      <span>{checkingUpdates ? 'Refreshing...' : 'Refresh'}</span>
                    </Button>
                  </Tooltip>
                  <Tooltip content="Reorder addons" side="bottom">
                    <Button
                      size="sm"
                      onClick={() => setReorderDialogOpen(true)}
                      variant="outline"
                      className="hidden shrink-0 gap-1.5 h-8 text-xs font-medium sm:inline-flex"
                      disabled={addons.length < 2}
                    >
                      <GripVertical className="h-3.5 w-3.5" />
                      <span className="hidden sm:inline">Reorder</span>
                    </Button>
                  </Tooltip>
                  <Tooltip content="Install from library" side="bottom">
                    <Button
                      size="sm"
                      onClick={() => setInstallFromLibraryOpen(true)}
                      variant="outline"
                      className="hidden shrink-0 gap-1.5 h-8 text-xs font-medium sm:flex"
                    >
                      <Library className="h-3.5 w-3.5" />
                      Library
                    </Button>
                  </Tooltip>
                </>
              )}
              {!isSelectionMode && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button size="sm" variant="outline" className="phone-target ml-0 w-full shrink-0 gap-1.5 h-8 text-xs font-medium sm:w-auto">
                      <Layers className="h-3.5 w-3.5" />
                      <span className="sm:hidden">Actions</span>
                      <span className="hidden sm:inline">Bulk Actions</span>
                      {updatesAvailable.length > 0 && (
                        <span data-theme-part="badge" className="ml-1 w-4 h-4 flex items-center justify-center text-xs font-semibold bg-primary text-primary-foreground rounded-full shrink-0">
                          {updatesAvailable.length}
                        </span>
                      )}
                      <ChevronDown className="h-3.5 w-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-56 max-w-[calc(100vw-2rem)]">
                    <DropdownMenuItem className="gap-2 sm:hidden" onClick={() => setInstallFromLibraryOpen(true)}>
                      <Library className="h-4 w-4" />
                      Install from Library
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className="gap-2 sm:hidden"
                      onClick={() => setReorderDialogOpen(true)}
                      disabled={addons.length < 2}
                    >
                      <GripVertical className="h-4 w-4" />
                      Reorder Addons
                    </DropdownMenuItem>
                    {addons.some(a => a.flags?.enabled === false) && (
                      <DropdownMenuItem className="gap-2 sm:hidden" onClick={toggleHideDisabled}>
                        <List className="h-4 w-4" />
                        {hideDisabled ? 'Show disabled' : 'Hide disabled'}
                      </DropdownMenuItem>
                    )}
                    {updatesAvailable.length > 0 && (
                      <DropdownMenuItem className="gap-2" onClick={handleUpdateAll} disabled={updatingAll}>
                        <AnimatedUpdateIcon className="h-4 w-4" isAnimating={updatingAll} />
                        Update All ({updatesAvailable.length})
                      </DropdownMenuItem>
                    )}
                      <DropdownMenuItem className="gap-2" onClick={handleReinstallAll} disabled={updatingAll}>
                        <Zap className="h-4 w-4 text-success" />
                      Force Reinstall All
                    </DropdownMenuItem>
                      <DropdownMenuItem className="gap-2" onClick={() => setBulkSaveOpen(true)}>
                        <Save className="h-4 w-4" />
                      Save All to Library
                    </DropdownMenuItem>
                    <DropdownMenuItem className="gap-2" onClick={() => setShowAccountDiff(true)}>
                        <ArrowLeftRight className="h-4 w-4 shrink-0" />
                      Compare Accounts
                    </DropdownMenuItem>
                    <DropdownMenuItem className="gap-2" onClick={() => setBulkUrlReplaceOpen(true)} disabled={addons.length === 0}>
                        <Wand2 className="h-4 w-4 text-primary" />
                      Find &amp; Replace URL
                    </DropdownMenuItem>
                    {addons.some(a => !a.flags?.protected) ? (
                      <DropdownMenuItem className="gap-2" onClick={handleProtectAll}>
                        <AnimatedShieldIcon className="h-4 w-4 text-primary" />
                        Protect All
                      </DropdownMenuItem>
                    ) : (
                      <DropdownMenuItem className="gap-2" onClick={handleUnprotectAll}>
                        <AnimatedShieldIcon className="h-4 w-4 text-muted-foreground" />
                        Unprotect All
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem className="gap-2" onClick={handleEnableAll}>
                        <Zap className="h-4 w-4 text-success" />
                      Enable All
                    </DropdownMenuItem>
                    <DropdownMenuItem className="gap-2" onClick={handleDisableAll}>
                        <X className="h-4 w-4 text-destructive" />
                      Disable All
                    </DropdownMenuItem>
                    {addons.some(a => !a.metadata?.hideConfigure) ? (
                      <DropdownMenuItem className="gap-2" onClick={handleHideConfigureAll}>
                        <EyeOff className="h-4 w-4 text-muted-foreground" />
                        Hide Configure All
                      </DropdownMenuItem>
                    ) : (
                      <DropdownMenuItem className="gap-2" onClick={handleShowConfigureAll}>
                        <EyeOff className="h-4 w-4 text-primary" />
                        Show Configure All
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem className="gap-2" onClick={() => setShowClearAllConfirm(true)} disabled={!hasPlatformConnection(account) || addons.length === 0}>
                        <Trash2 className="h-4 w-4 text-destructive" />
                        Clear All Addons
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}

              {addons.some(a => a.flags?.enabled === false) && !isSelectionMode && (
                <Tooltip content={hideDisabled ? 'Show disabled addons' : 'Hide disabled addons'} side="bottom">
                  <Button
                    size="sm"
                    onClick={toggleHideDisabled}
                    variant="outline"
                    className="hidden h-8 shrink-0 text-xs font-medium sm:flex"
                  >
                    {hideDisabled ? 'Show disabled' : 'Hide disabled'}
                  </Button>
                </Tooltip>
              )}

              <Button
                size="sm"
                variant="outline"
                onClick={toggleSelectionMode}
                className="phone-target w-full shrink-0 gap-1.5 h-8 px-3 text-xs font-medium sm:w-auto sm:px-4"
              >
                {isSelectionMode ? <X className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" />}
                <span>{isSelectionMode ? "Cancel" : "Select"}</span>
              </Button>

              {isSelectionMode && (
                <Button
                  size="sm"
                  onClick={selectAllAddons}
                   variant="outline"
                   className="phone-target w-full shrink-0 sm:w-auto sm:flex-none h-8 gap-1.5 text-xs font-medium"
                >
                  <Check className="h-3.5 w-3.5" />
                  {selectedAddonUrls.size === filteredAddons.length && filteredAddons.length > 0 ? 'Deselect All' : 'Select All'}
                </Button>
              )}

              {!isSelectionMode && (
                <Button
                  onClick={() => openAddAddonDialog(accountId)}
                  size="sm"
                  className="phone-target w-full shrink-0 gap-1.5 h-8 text-xs font-medium sm:w-auto"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Install
                </Button>
              )}
            </div>
          </ToolbarShell>

          <OperationProgress
            status={refreshProgress.status}
            current={refreshProgress.current}
            total={refreshProgress.total}
            percent={refreshProgress.percent}
            label={refreshProgress.label}
            detail={refreshProgress.detail}
          />

          {addons.length === 0 ? (
            <EmptyState
              icon={<Library className="h-6 w-6" />}
              title="No addons installed"
              description="Install your first addon to start streaming. Add it from a manifest URL, or pick from your saved Library."
              action={<Button className="phone-target" onClick={() => openAddAddonDialog(accountId)}>Install First Addon</Button>}
            />
          ) : filteredAddons.length === 0 ? (
            <EmptyState
              icon={<Search className="h-6 w-6" />}
              title="No addons match your search"
              description="Try a different keyword, or clear the search to see every installed addon."
              action={<Button variant="outline" onClick={() => setSearchQuery('')}>Clear Search</Button>}
            />
          ) : (
            <div data-theme-part="panel" className="rounded-2xl border border-border/40 bg-card/40 p-3 shadow-sm">
            <>
            <StaggerContainer>
              <div
                onFocusCapture={(event) => {
                  const el = (event.target as HTMLElement).closest('[data-addon-key]')
                  if (el) setFocusedAddonKey(el.getAttribute('data-addon-key'))
                }}
                onBlurCapture={(event) => {
                  const next = event.relatedTarget
                  if (!(next instanceof Node) || !event.currentTarget.contains(next)) setFocusedAddonKey(null)
                }}
              >
              <WindowedGrid
                count={filteredAddons.length}
                columns={addonColumns}
                estimateRowHeight={effectiveAddonListView === 'list' ? 132 : 260}
                gap={effectiveAddonListView === 'list' ? 8 : 16}
                getKey={addonRowKey}
                keepIndex={focusedAddonIndex}
                renderCell={(cellIndex) => {
                const addon = filteredAddons[cellIndex]
                if (!addon) return null
                const originalIndex = addonIndexMap.get(addon) ?? 0
                const normUrl = addon.transportUrl.toLowerCase()
                const linkedRule = linkedRuleMap.get(normUrl)
                const primaryUrl = linkedRule?.priorityChain?.[0]
                const primaryAddon = primaryUrl
                  ? addonUrlMap.get(primaryUrl.toLowerCase()) ?? null
                  : null
                const primaryRule = primaryRuleMap.get(normUrl)
                return (
                  <div key={addonIdentity(addon)} data-addon-key={addonIdentity(addon)} className="h-full">
                  <StaggerItem animate={!debouncedSearchQuery.trim()}>
                    <AddonCard
                      index={originalIndex}
                      addon={addon}
                      accountId={accountId}
                      accountAuthKey={accountAuthKey}
                      onRemove={handleRemoveAddon}
                      onUpdate={stableUpdateAddon}
                      latestVersion={getLatestAddonVersion(latestVersions, addon)}
                      manifestChange={manifestChangeHints[addon.manifest.id]}
                      isOnline={healthStatus[addon.manifest.id]?.isOnline}
                      healthError={healthStatus[addon.manifest.id]?.error}
                      healthLatencyMs={healthStatus[addon.manifest.id]?.latencyMs}
                      isSelectionMode={isSelectionMode}
                      onToggleSelect={toggleAddonSelection}
                      onLongPress={handleAddonLongPress}
                      selectionId={`${addon.transportUrl}::${originalIndex}`}
                      isSelected={selectedAddonUrls.has(`${addon.transportUrl}::${originalIndex}`)}
                      failoverPrimaryName={linkedRule && primaryAddon ? (primaryAddon.metadata?.customName || primaryAddon.manifest.name) : undefined}
                      failoverPaused={linkedRule ? !linkedRule.isActive : undefined}
                      isPrimary={!!primaryRule}
                      isPrimaryPaused={primaryRule ? !primaryRule.isActive : undefined}
                      isInstalled={installedKeys.has(`${addon.manifest.id}::${addon.transportUrl}`)}
                      isSaved={isSavedAddon(addon)}
                      compact={effectiveAddonListView === 'list'}
                    />
                  </StaggerItem>
                  </div>
                )
                }}
              />
              </div>
            </StaggerContainer>
            </>
            </div>
          )}
        </TabsContent>

        <TabsContent value="failover">
          <Suspense fallback={null}>
            <FailoverManager
              accountId={accountId}
              activeView={failoverViewByTab[activeTab as keyof typeof failoverViewByTab] ?? 'rules'}
              onActiveViewChange={handleFailoverViewChange}
            />
          </Suspense>
        </TabsContent>

        <TabsContent value="changelog">
          <AddonChangelog accountId={accountId} />
        </TabsContent>

        <TabsContent value="connections">
          <div className="space-y-4">
            <Suspense fallback={null}>
            <ConnectionManager
              accountId={accountId}
              account={account ?? undefined}
              connections={account?.connections}
              onShowInstalledAddons={() => handleTabChange('addons')}
            />
            </Suspense>

          </div>
        </TabsContent>
      </Tabs>

      <DeployToAllConfirm
        addonLabel={shownBulkDeploy?.payload.label ?? ''}
        targets={shownBulkDeploy?.targets ?? null}
        onCancel={() => { bulkDeployGate.cancel(); setBulkDeployRequest(null) }}
        onConfirm={() => {
          setBulkDeployRequest(null)
          const request = bulkDeployGate.take(accountId)
          if (request) void handleBulkDeployToAll(request.targets.map(t => t.id), request.payload.urls, request.payload.label)
        }}
      />

      <AddonReorderDialog
        accountId={accountId}
        addons={addons}
        open={reorderDialogOpen}
        onOpenChange={setReorderDialogOpen}
      />



      {
        account && installDialogMounted && (
          <>
            <Suspense fallback={null}>
              <InstallSavedAddonDialog
                accountId={accountId}
                accountAuthKey={account ? getStremioAuthKey(account) : ''}
                open={installFromLibraryOpen}
                onOpenChange={setInstallFromLibraryOpen}
                installedAddons={addons}
              />
            </Suspense>
          </>
        )
      }

      <AccountAddonDiffDialog open={showAccountDiff} onOpenChange={setShowAccountDiff} initialAccountId={accountId} />

      <BulkSaveDialog
        open={bulkSaveOpen}
        onOpenChange={setBulkSaveOpen}
        addons={isSelectionMode && selectedAddonUrls.size > 0
          ? addons.filter((_, index) => selectedAddonUrls.has(`${addons[index].transportUrl}::${index}`))
          : addons}
        accountId={accountId}
        title={isSelectionMode && selectedAddonUrls.size > 0 ? `Save ${selectedAddonUrls.size} Selected` : 'Save Addons to Library'}
      />

      <BulkUrlReplaceDialog
        open={bulkUrlReplaceOpen}
        onOpenChange={setBulkUrlReplaceOpen}
        accountId={accountId}
        accountAddons={addons}
        accountName={displayName}
      />

      <AccountPickerDialog
        open={showBulkAccountPicker}
        onOpenChange={setShowBulkAccountPicker}
        title="Clone Addons"
        description="Select accounts to clone the selected addons to."
        onConfirm={handleBulkCloneToAccounts}
        confirmLabel="Clone"
      />

      <ConfirmationDialog
        open={showDeleteConfirm}
        onOpenChange={setShowDeleteConfirm}
        title={`Delete ${selectedAddonUrls.size} Addon${selectedAddonUrls.size !== 1 ? 's' : ''}?`}
        description={
          <>
            Are you sure you want to delete {selectedAddonUrls.size} selected addon{selectedAddonUrls.size !== 1 ? 's' : ''}? This action cannot be undone.
            {protectedInSelection > 0 && (
              <p className="mt-2 p-2 bg-destructive/10 text-destructive text-xs rounded border border-destructive/20 font-medium">
                Note: This includes {protectedInSelection} protected addon{protectedInSelection !== 1 ? 's' : ''}.
              </p>
            )}
          </>
        }
        confirmText="Delete Addons"
        isDestructive={true}
        onConfirm={handleBulkDeleteConfirm}
        isLoading={updatingAll}
        disabled={updatingAll}
        impactItems={deleteConfirmationNames.length > 0 ? deleteConfirmationNames : undefined}
      />

      <ConfirmationDialog
        open={showClearAllConfirm}
        onOpenChange={setShowClearAllConfirm}
        title="Clear All Addons"
        description={`This will permanently remove all ${account?.addons.length || 0} addons from ${displayName}. This action cannot be undone.`}
        confirmText="Clear All"
        isDestructive={true}
        onConfirm={handleClearAllAddons}
        isLoading={updatingAll}
        disabled={updatingAll}
      />

      <FloatingActionBar
        open={isSelectionMode && selectedAddonUrls.size > 0}
        selectedCount={selectedAddonUrls.size}
        totalCount={filteredAddons.length}
        onClearSelection={() => { setIsSelectionMode(false); setSelectedAddonUrls(new Set()) }}
        actions={[
          {
            label: allEnabled ? 'Disable' : 'Enable',
            icon: allEnabled ? <X className="h-3.5 w-3.5 text-destructive" /> : <Zap className="h-3.5 w-3.5 text-success" />,
            onClick: allEnabled ? handleBulkDisable : handleBulkEnable,
            tooltip: allEnabled ? 'Disable selected' : 'Enable selected',
          },
          {
            label: allProtected ? 'Unprotect' : 'Protect',
            icon: <Shield className={cn("h-3.5 w-3.5", allProtected ? "fill-primary/20 text-primary" : "")} />,
            onClick: allProtected ? handleUnprotectSelected : handleProtectSelected,
            tooltip: allProtected ? 'Unprotect selected' : 'Protect selected',
          },
          {
            label: allHideConfigure ? 'Show Configure' : 'Hide Configure',
            icon: <EyeOff className={cn("h-3.5 w-3.5", allHideConfigure ? "text-primary" : "text-muted-foreground")} />,
            onClick: allHideConfigure ? handleShowConfigureSelected : handleHideConfigureSelected,
            tooltip: allHideConfigure ? 'Show configure button' : 'Hide configure button',
          },
          {
            label: 'Clone',
            icon: <Copy className="h-3.5 w-3.5" />,
            onClick: () => setShowBulkAccountPicker(true),
            disabled: isBulkActionLoading,
            tooltip: 'Clone to other accounts',
          },
          {
            label: 'Deploy to All',
            icon: <Download className="h-3.5 w-3.5" />,
            onClick: openBulkDeployToAll,
            disabled: isBulkActionLoading,
            tooltip: 'Deploy to all accounts',
          },
          {
            label: `Reinstall (${selectedAddonUrls.size})`,
            icon: <AnimatedUpdateIcon className="h-3.5 w-3.5" isAnimating={updatingAll} />,
            onClick: handleReinstallSelected,
            disabled: updatingAll,
            tooltip: 'Reinstall selected addons',
          },
          {
            label: 'Save',
            icon: <Save className="h-3.5 w-3.5" />,
            onClick: () => setBulkSaveOpen(true),
            tooltip: 'Save to library',
          },
          ...(selectedAddonUrls.size >= 2 ? [{
            label: 'Autopilot',
            icon: <Zap className="h-3.5 w-3.5 text-warning" />,
            onClick: handleCreateRule,
            variant: 'default' as const,
            tooltip: 'Create failover rule',
          }] : []),
          {
            label: 'Delete',
            icon: <Trash2 className="h-3.5 w-3.5" />,
            onClick: handleBulkDeleteClick,
            disabled: updatingAll,
            variant: 'destructive' as const,
            tooltip: 'Delete selected addons',
          },
        ]}
      />

      <ConfirmationDialog
        open={!!profileToDelete}
        onOpenChange={(open) => !open && setProfileToDelete(null)}
        title="Delete Setup?"
        description={`Are you sure you want to delete the setup "${profileToDelete?.name}"? This cannot be undone.`}
        confirmText="Delete"
        isDestructive={true}
        onConfirm={handleDeleteProfile}
      />

      <Dialog open={!!profileToEdit} onOpenChange={(open) => !open && setProfileToEdit(null)}>
        <DialogContent className="sm:max-w-[425px]">
          <DialogHeader>
            <DialogTitle>Rename Setup</DialogTitle>
            <DialogDescription>
              Enter a new name for this setup.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="profile-name">Setup Name</Label>
              <Input
                id="profile-name"
                placeholder="e.g. Kids, Secondary, Test"
                value={profileEditName}
                onChange={(e) => setProfileEditName(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleSaveProfile()}
                autoFocus
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="subtle" onClick={() => setProfileToEdit(null)}>Cancel</Button>
            <Button onClick={handleSaveProfile} disabled={profileEditLoading || !profileEditName.trim()}>
              {profileEditLoading ? 'Saving...' : 'Save'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AccountSetupCreateDialog
        isOpen={isCreateProfileOpen}
        onClose={() => setIsCreateProfileOpen(false)}
        accountName={displayName}
        onConfirm={handleCreateProfileConfirm}
      />
    </div >
  )
}
