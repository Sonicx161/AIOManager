import { useState, useMemo, useEffect, useCallback, useRef, useSyncExternalStore, Suspense, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useVaultStore } from '@/store/vaultStore'
import { useAuthStore } from '@/store/authStore'
import { useProviderStore } from '@/store/providerStore'
import { useAccountStore } from '@/store/accountStore'
import { useAddonStore } from '@/store/addonStore'
import { findVaultKeyUsage } from '@/lib/vault-key-usage'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { Skeleton } from '@/components/ui/skeleton'
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog'
import { SquircleOverlay } from '@/components/ui/squircle-overlay'
import { VaultEmptyState } from '@/components/common/PageEmptyStates'

import { CircularProgress } from '@/components/ui/circular-progress'
import { NumberTicker } from '@/components/ui/number-ticker'
import {
    Lock, Plus, Search, Eye, EyeOff, Edit2,
    Trash2, ExternalLink, ShieldCheck, Shield, Clock, AlertTriangle,
    List, Cloud, Layers, Cable, Database, Magnet,
    Type, Activity, Sparkles, Wrench, ChevronLeft, X,
    ArrowDownAZ, ArrowUpDown, Hash,
} from 'lucide-react'
import { AnimatedRefreshIcon } from '@/components/ui/AnimatedIcons'
import { VAULT_GROUPS, getKeyAbbr, PROVIDERS, resolveVaultGroup } from '@/lib/constants'
import { cn, getTimeAgo, safeHref } from '@/lib/utils'
import { toast } from '@/hooks/use-toast'
import { copyToClipboard } from '@/lib/clipboard'
import { scheduleUndoable, usePendingUndoIds } from '@/lib/undo-action'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { getActiveWorkspaceId, subscribeWorkspaceChanges } from '@/lib/workspace-persistence'
import { VaultKey } from '@/types/vault'
import { ProviderLogo } from '@/components/vault/ProviderLogo'
import { lazyChunk } from '@/lib/lazy-chunk'

import { ProviderHealth } from '@/types/provider'

const VaultKeyDialog = lazyChunk(() => import('@/components/vault/VaultKeyDialog').then(m => ({ default: m.VaultKeyDialog })))

const GROUP_ICONS: Record<string, typeof Cloud> = {
    'Debrid Services': Cloud,
    'AIOStreams': Layers,
    'Usenet Providers': Cable,
    'Usenet Indexers': Database,
    'Torrent Indexers': Magnet,
    'Subtitles': Type,
    'Metadata & Trackers': Activity,
    'AI Services': Sparkles,
    'VPN': ShieldCheck,
    'Custom': Wrench,
}

type SmartFilter = 'all' | 'recent' | 'expiring'
type ActiveFilter = { type: 'smart'; id: SmartFilter } | { type: 'group'; name: string }
type CategorySort = 'default' | 'alpha' | 'count'
type EntrySort = 'default' | 'name-asc' | 'name-desc' | 'updated'

const CATEGORY_SORT_KEY = 'vault-category-sort'
const ENTRY_SORT_KEY = 'vault-entry-sort'

function loadCategorySort(): CategorySort {
    const v = localStorage.getItem(CATEGORY_SORT_KEY)
    return v === 'alpha' || v === 'count' ? v : 'default'
}

function loadEntrySort(): EntrySort {
    const v = localStorage.getItem(ENTRY_SORT_KEY)
    return v === 'name-asc' || v === 'name-desc' || v === 'updated' ? v : 'default'
}

// Search + sort header shared by the desktop list and the mobile filter panel.
function VaultSearchSort({ search, setSearch, entrySort, setEntrySort, className, inputClassName }: {
    search: string
    setSearch: (value: string) => void
    entrySort: EntrySort
    setEntrySort: (updater: (current: EntrySort) => EntrySort) => void
    className: string
    inputClassName?: string
}) {
    return (
        <div className={className}>
            <div className="flex items-center gap-2">
                <div data-theme-part="input" className={cn('h-8 rounded-lg bg-muted/30 border border-border/40 flex items-center px-2.5 gap-2 flex-1 min-w-0 transition-[border-color,box-shadow] focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/20', inputClassName)}>
                    <Search className="w-3.5 h-3.5 text-muted-foreground" />
                    <input
                        value={search}
                        onChange={e => setSearch(e.target.value)}
                        placeholder="Search vault..."
                        className="bg-transparent outline-none flex-1 min-w-0 text-xs text-foreground placeholder-muted-foreground focus:outline-none focus-visible:outline-none focus-visible:ring-0"
                    />
                    {search && (
                        <button data-theme-part="button" onClick={() => setSearch('')} className="text-muted-foreground hover:text-foreground" aria-label="Clear search">
                            <X className="w-3 h-3" />
                        </button>
                    )}
                </div>
                <Tooltip content={entrySort === 'default' ? 'Default order' : entrySort === 'name-asc' ? 'Name A-Z' : entrySort === 'name-desc' ? 'Name Z-A' : 'Recently updated'} side="top">
                    <button
                        data-theme-part="button"
                        onClick={() => setEntrySort(s => s === 'default' ? 'name-asc' : s === 'name-asc' ? 'name-desc' : s === 'name-desc' ? 'updated' : 'default')}
                        className="h-8 w-8 shrink-0 rounded-lg border border-border/40 bg-muted/30 flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors"
                        aria-label="Toggle entry sort"
                    >
                        {entrySort === 'default' ? <ArrowUpDown className="w-3.5 h-3.5" /> : entrySort === 'name-asc' ? <ArrowDownAZ className="w-3.5 h-3.5" /> : entrySort === 'name-desc' ? <ArrowDownAZ className="w-3.5 h-3.5 rotate-180" /> : <Clock className="w-3.5 h-3.5" />}
                    </button>
                </Tooltip>
            </div>
        </div>
    )
}



function StatusDot({ status, daysRemaining }: { status?: string; daysRemaining?: number | null }) {
    const isExpired = status === 'expired'
    const isInvalid = status === 'invalid'
    const isError = status === 'error'
    const isActive = status === 'active'
    const isExpiring = isActive && daysRemaining != null && daysRemaining <= 30

    const color = isExpired || isInvalid || isError
        ? 'bg-destructive'
        : isExpiring
            ? 'bg-warning'
            : isActive
                ? 'bg-success'
                : 'bg-muted-foreground/30'

    return <span className={`w-2 h-2 rounded-full shrink-0 ${color}${isActive ? ' animate-pulse' : ''}`} />
}

function ProviderTile({ k, size = 32 }: { k: VaultKey; size?: number }) {
    const abbr = getKeyAbbr(k)
    return (
        <div className="relative shrink-0 flex items-center justify-center" style={{ width: size, height: size }}>
            <SquircleOverlay />
            <span className="relative z-10 flex h-full w-full items-center justify-center leading-none font-bold text-muted-foreground" style={{ fontSize: size * 0.35 }}>
                <ProviderLogo
                    catalogId={k.catalogId}
                    provider={k.provider}
                    fallback={abbr}
                    className="flex h-[72%] w-[72%] items-center justify-center rounded-md border border-black/10 bg-[#fafafa] p-0.5"
                    imgClassName="h-full w-full rounded object-contain"
                />
            </span>
        </div>
    )
}

function getProviderLabel(keyData: VaultKey) {
    return keyData.provider === 'other' && keyData.customProviderName
        ? keyData.customProviderName
        : PROVIDERS.find(p => p.value === keyData.provider)?.label ?? keyData.provider
}

function getCompactProviderLabel(keyData: VaultKey) {
    const providerLabel = getProviderLabel(keyData)
    return keyData.name.toLowerCase().includes(providerLabel.toLowerCase()) ? null : providerLabel
}

function formatEntryCount(count: number) {
    return `${count} ${count === 1 ? 'entry' : 'entries'}`
}

function KeyDetailPanel({
    keyData,
    health,
    onEdit,
    onDelete,
    isRefreshing,
    onRefresh,
}: {
    keyData: VaultKey
    health?: ProviderHealth
    onEdit: () => void
    onDelete: () => void
    isRefreshing: boolean
    onRefresh: () => void
}) {
    const [reveal, setReveal] = useState(false)
    const [copied, setCopied] = useState(false)
    const navigate = useNavigate()
    const accounts = useAccountStore(s => s.accounts)
    const library = useAddonStore(s => s.library)
    const usedBy = useMemo(
        () => findVaultKeyUsage(keyData, accounts, Object.values(library)),
        [keyData, accounts, library],
    )

    const providerLabel = getProviderLabel(keyData)
    const dashboardUrl = keyData.customDashboardUrl || PROVIDERS.find(p => p.value === keyData.provider)?.url
    const safeServerUrl = keyData.serverUrl ? safeHref(keyData.serverUrl) : '#'
    const safeDashboardUrl = dashboardUrl ? safeHref(dashboardUrl) : '#'
    const group = resolveVaultGroup(keyData.provider, keyData.group)

    const isActive = health?.status === 'active'
    const isExpired = health?.status === 'expired'
    const isInvalid = health?.status === 'invalid'
    const isError = health?.status === 'error'
    const daysRemaining = health?.daysRemaining
    const isExpiring = isActive && daysRemaining != null && daysRemaining <= 30
    const isExpiringSoon = isActive && daysRemaining != null && daysRemaining <= 7

    const years = daysRemaining != null ? Math.floor(daysRemaining / 365) : 0
    const months = daysRemaining != null ? Math.floor((daysRemaining % 365) / 30) : 0
    const days = daysRemaining != null ? daysRemaining % 30 : 0

    return (
        <div className="p-4 sm:p-6 lg:p-10 xl:p-12 max-w-5xl mx-auto w-full">
            <div className="flex items-start gap-3 sm:gap-4 lg:gap-6 mb-7 lg:mb-9">
                <ProviderTile k={keyData} size={56} />
                <div className="flex min-w-0 flex-1 flex-col gap-3 pt-1 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 w-full sm:w-auto">
                        <div className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground mb-0.5">
                            {group}
                        </div>
                        <h1 className="truncate text-2xl lg:text-3xl font-bold tracking-tight leading-tight">{keyData.name}</h1>
                        <div className="text-xs text-muted-foreground mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className="min-w-0 truncate">{providerLabel}</span>
                            <span className="shrink-0">·</span>
                            <StatusDot status={health?.status} daysRemaining={daysRemaining} />
                            <span className="shrink-0">{isActive ? 'Active' : isExpired ? 'Expired' : isInvalid ? 'Invalid' : isError ? 'Error' : 'Unknown'}</span>
                            <span className="shrink-0">·</span>
                            <span className="shrink-0 whitespace-nowrap">Updated {getTimeAgo(new Date(keyData.updatedAt))}</span>
                            {isExpiring && (
                                <>
                                    <span className="shrink-0">·</span>
                                    <span className="flex shrink-0 items-center gap-1 text-warning font-semibold">
                                        <AlertTriangle className="w-3 h-3" /> Rotate soon
                                    </span>
                                </>
                            )}
                            {isExpiringSoon && (
                                <>
                                    <span className="shrink-0">·</span>
                                    <span className="flex shrink-0 items-center gap-1 text-warning font-semibold">
                                        <AlertTriangle className="w-3 h-3" /> Expiring soon
                                    </span>
                                </>
                            )}
                        </div>
                    </div>
                    <div className="flex w-full shrink-0 items-center gap-1.5 sm:w-auto">
                        <Button
                            variant="outline"
                            size="sm"
                            onClick={onEdit}
                            className="surface-raised min-h-11 min-w-11 flex-1 gap-1.5 rounded-lg px-2.5 text-xs font-medium sm:h-8 sm:min-h-0 sm:min-w-0 sm:flex-none"
                        >
                            <Edit2 className="w-3.5 h-3.5 shrink-0" />
                            <span>Edit</span>
                        </Button>
                        <Tooltip content="Delete key" side="bottom">
                            <Button
                                variant="outline"
                                size="sm"
                                onClick={onDelete}
                                className="surface-raised min-h-11 min-w-11 flex-1 gap-1.5 rounded-lg px-2.5 text-xs font-medium text-destructive/80 hover:text-destructive sm:h-8 sm:min-h-0 sm:min-w-0 sm:flex-none"
                            >
                                <Trash2 className="w-3.5 h-3.5 shrink-0" />
                                <span>Delete</span>
                            </Button>
                        </Tooltip>
                    </div>
                </div>
            </div>

            <div data-theme-part="field" className="surface-card rounded-2xl overflow-hidden mb-5">
                <div className="px-5 pt-4 pb-2 flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">API Key</span>
                    <div className="flex items-center gap-1.5">
                        <button
                            data-theme-part="button"
                            onClick={() => setReveal(r => !r)}
                            className="surface-raised flex min-h-11 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-muted-foreground hover:brightness-110 sm:h-7 sm:min-h-0"
                        >
                            {reveal ? <EyeOff className="w-3 h-3 shrink-0" /> : <Eye className="w-3 h-3 shrink-0" />}
                            {reveal ? 'Hide' : 'Reveal'}
                        </button>
                        <button
                            data-theme-part="button"
                            onClick={async () => {
                                if (await copyToClipboard(keyData.value)) {
                                    setCopied(true)
                                    setTimeout(() => setCopied(false), 1200)
                                } else {
                                    toast({ variant: 'destructive', title: 'Copy Failed', description: 'Clipboard access was denied.' })
                                }
                            }}
                            className="surface-raised flex min-h-11 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-primary hover:brightness-110 sm:h-7 sm:min-h-0"
                        >
                            {copied ? '✓ Copied' : 'Copy'}
                        </button>
                    </div>
                </div>
                <div className="px-5 pb-5 pt-2">
                    <div className="surface-well min-w-0 overflow-hidden rounded-xl px-4 py-4">
                        <div className={cn('min-w-0 font-mono text-sm tracking-wide select-all', reveal ? 'break-all' : 'overflow-hidden text-ellipsis whitespace-nowrap')}>
                            {reveal ? keyData.value : '•'.repeat(Math.min(keyData.value.length, 40))}
                        </div>
                    </div>
                </div>
            </div>

            {keyData.serverUrl && (
                <div data-theme-part="field" className="surface-card rounded-2xl overflow-hidden mb-5">
                    <div className="px-5 pt-4 pb-2 flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">Server</span>
                        {safeServerUrl !== '#' && (
                        <a
                            data-theme-part="button"
                            href={safeServerUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="surface-raised flex min-h-11 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-primary hover:brightness-110 sm:h-7 sm:min-h-0"
                        >
                            <ExternalLink className="w-3 h-3 shrink-0" />
                            Open
                        </a>
                        )}
                    </div>
                    <div className="px-5 pb-5 pt-2">
                        <div className="surface-well rounded-xl px-4 py-3">
                            <span className="font-mono text-sm break-all tracking-wide select-all">{keyData.serverUrl}</span>
                        </div>
                    </div>
                </div>
            )}

            {health && (
                <div data-theme-part="panel" className="surface-card rounded-2xl overflow-hidden mb-5">
                    <div className="px-5 pt-4 pb-2 flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">Subscription</span>
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={onRefresh}
                            disabled={isRefreshing}
                            className="surface-raised min-h-11 gap-1 rounded-full px-2.5 text-xs text-muted-foreground hover:brightness-110 sm:h-7 sm:min-h-0"
                        >
                            <AnimatedRefreshIcon isRefreshing={isRefreshing} className="w-3 h-3" />
                            Sync
                        </Button>
                    </div>
                    <div className="px-5 py-5 flex items-center gap-5">
                        <CircularProgress
                            value={daysRemaining != null ? Math.min((daysRemaining / 365) * 100, 100) : 0}
                            size={56}
                            strokeWidth={4}
                            color={
                                isActive && daysRemaining != null && daysRemaining > 30
                                    ? 'hsl(var(--success))'
                                    : isActive
                                        ? 'hsl(var(--warning))'
                                        : 'hsl(var(--destructive))'
                            }
                        >
                            <span className="text-xs font-bold uppercase tracking-tight leading-none">
                                {isActive ? '✓' : isExpired ? 'EXP' : isInvalid ? 'INV' : 'ERR'}
                            </span>
                        </CircularProgress>
                        <div>
                            {daysRemaining !== null && daysRemaining !== undefined ? (
                                <div className="text-2xl font-bold leading-tight">
                                    {years > 0 && <><NumberTicker value={years} />y</>}
                                    {months > 0 && <>{years > 0 ? ' ' : ''}<NumberTicker value={months} />mo</>}
                                    {(days > 0 || (years === 0 && months === 0)) && (
                                        <>{(years > 0 || months > 0) ? ' ' : ''}{days === 0 ? '0' : <NumberTicker value={days} />}d</>
                                    )}
                                </div>
                            ) : (
                                <div className="text-2xl font-bold text-muted-foreground leading-tight">-</div>
                            )}
                            {health.expiresAt ? (
                                <div className="text-xs text-muted-foreground mt-0.5">
                                    Expires {new Date(health.expiresAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}
                                </div>
                            ) : null}
                            {health.planLabel ? (
                                <div className="text-xs text-muted-foreground mt-0.5">
                                    {health.planLabel} plan
                                </div>
                            ) : null}
                            {health.error && (
                                <div className="text-xs text-destructive mt-0.5 italic">{health.error}</div>
                            )}
                        </div>
                    </div>
                </div>
            )}

            <div data-theme-part="panel" className="surface-card rounded-2xl overflow-hidden mb-5">
                <div className="px-5 pt-4 pb-2">
                    <span className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">Used by</span>
                </div>
                <div className="px-5 pb-5 pt-2">
                    {!usedBy.linked ? (
                        <p className="text-sm text-muted-foreground">Not linked to an instance.</p>
                    ) : usedBy.accounts.length === 0 && usedBy.savedAddons.length === 0 ? (
                        <p className="text-sm text-muted-foreground">Not used by any account or saved addon.</p>
                    ) : (
                        <div className="space-y-2">
                            {usedBy.accounts.map((use, index) => (
                                <button
                                    key={`account-${use.accountId}-${index}`}
                                    data-theme-part="button"
                                    onClick={() => navigate(`/account/${use.accountId}`)}
                                    className="surface-well phone-target flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm hover:brightness-110"
                                >
                                    <span className="min-w-0 flex-1 truncate">
                                        <span className="font-medium">{use.addonName}</span>
                                        <span className="text-muted-foreground"> · {use.accountName}{use.profileName ? ` · ${use.profileName}` : ''}{use.serverOnly ? ' · same server' : ''}</span>
                                    </span>
                                    <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                </button>
                            ))}
                            {usedBy.savedAddons.map((use) => (
                                <button
                                    key={`saved-${use.savedAddonId}`}
                                    data-theme-part="button"
                                    onClick={() => navigate('/saved-addons')}
                                    className="surface-well phone-target flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm hover:brightness-110"
                                >
                                    <span className="min-w-0 flex-1 truncate">
                                        <span className="font-medium">{use.addonName}</span>
                                        <span className="text-muted-foreground"> · Saved addon{use.serverOnly ? ' · same server' : ''}</span>
                                    </span>
                                    <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                </button>
                            ))}
                        </div>
                    )}
                </div>
            </div>

            <div className="grid grid-cols-1 gap-4 mb-5 sm:grid-cols-2 xl:grid-cols-4">
                <div data-theme-part="panel" className="surface-card rounded-2xl p-4">
                    <div className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground mb-1">Provider</div>
                    <div className="text-sm font-semibold flex items-center gap-2">
                        <ProviderTile k={keyData} size={20} />
                        {providerLabel}
                    </div>
                </div>
                <div data-theme-part="panel" className="surface-card rounded-2xl p-4">
                    <div className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground mb-1">Group</div>
                    <div className="text-sm font-semibold">{group}</div>
                </div>
                <div data-theme-part="panel" className="surface-card rounded-2xl p-4">
                    <div className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground mb-1">Last Checked</div>
                    <div className="text-sm font-semibold">
                        {health?.lastChecked ? getTimeAgo(new Date(health.lastChecked)) : 'Never'}
                    </div>
                </div>
                <div data-theme-part="panel" className="surface-card rounded-2xl p-4">
                    <div className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground mb-1">Key ID</div>
                    <div className="text-sm font-mono text-muted-foreground truncate">{keyData.id.slice(0, 8)}…</div>
                </div>
            </div>

            {dashboardUrl && (
                <div data-theme-part="panel" className="surface-card rounded-2xl overflow-hidden mb-5">
                    {safeDashboardUrl !== '#' ? (
                    <a
                        data-theme-part="button"
                        href={safeDashboardUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex items-center gap-3 px-5 py-4 hover:bg-muted/40 transition-colors"
                    >
                        <span className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-primary/12 text-primary">
                            <ExternalLink className="w-3.5 h-3.5" />
                        </span>
                        <div className="flex-1 min-w-0">
                            <div className="text-sm font-semibold">Open provider dashboard</div>
                            <div className="text-xs text-muted-foreground truncate">{dashboardUrl}</div>
                        </div>
                    </a>
                    ) : (
                    <div className="flex items-center gap-3 px-5 py-4">
                        <span className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-primary/12 text-primary">
                            <ExternalLink className="w-3.5 h-3.5" />
                        </span>
                        <div className="flex-1 min-w-0">
                            <div className="text-sm font-semibold">Open provider dashboard</div>
                            <div className="text-xs text-muted-foreground truncate select-all">{dashboardUrl}</div>
                        </div>
                    </div>
                    )}
                </div>
            )}

            <div className="text-xs text-muted-foreground mt-4 flex items-start gap-2">
                <ShieldCheck className="w-3.5 h-3.5 mt-0.5 text-success shrink-0" />
                <span>Keys are encrypted with AES-256-GCM using a key derived from your master password via PBKDF2-SHA256 (600K iterations). Your master password never leaves your device.</span>
            </div>
        </div>
    )
}

export function VaultPage() {
    useDocumentTitle('Vault')
    const keys = useVaultStore(s => s.keys)
    const encryptionKey = useAuthStore(s => s.encryptionKey)
    const vaultLoading = useVaultStore(s => s.loading)
    const vaultError = useVaultStore(s => s.error)
    const health = useProviderStore(s => s.health)
    const refreshProvider = useProviderStore(s => s.refreshProvider)
    const isRefreshing = useProviderStore(s => s.isRefreshing)
    const removeKey = useVaultStore(s => s.removeKey)
    const clearVault = useVaultStore(s => s.clearVault)
    const saveFailed = useVaultStore(s => s.saveFailed)

    const [activeFilter, setActiveFilter] = useState<ActiveFilter>({ type: 'smart', id: 'all' })
    const [selectedId, setSelectedId] = useState<string | null>(null)
    const [search, setSearch] = useState('')
    const [isDialogOpen, setIsDialogOpen] = useState(false)
    const [vaultDialogSeen, setVaultDialogSeen] = useState(false)
    useEffect(() => { if (isDialogOpen) setVaultDialogSeen(true) }, [isDialogOpen])
    const [editingKey, setEditingKey] = useState<VaultKey | null>(null)
    const [deleteConfirmation, setDeleteConfirmation] = useState<{ open: boolean; id: string; name: string }>({ open: false, id: '', name: '' })
    const pendingVaultDeletes = usePendingUndoIds('vault-delete')
    const [eraseAllOpen, setEraseAllOpen] = useState(false)
    const [isErasing, setIsErasing] = useState(false)
    const [desktopFilterOpen, setDesktopFilterOpen] = useState(true)
    const [mobileDetailId, setMobileDetailId] = useState<string | null>(null)
    const [mobileFocusIndex, setMobileFocusIndex] = useState(0)
    const [mobileFilterOpen, setMobileFilterOpen] = useState(true)
    const [categorySort, setCategorySort] = useState<CategorySort>(loadCategorySort)
    const [entrySort, setEntrySort] = useState<EntrySort>(loadEntrySort)
    const [isDesktopList, setIsDesktopList] = useState(() => typeof window === 'undefined' ? true : window.matchMedia('(min-width: 1024px)').matches)
    const [searchParams, setSearchParams] = useSearchParams()
    const linkedKeyId = searchParams.get('key')

    // Re-initialize when the workspace changes mid-init.
    const workspaceId = useSyncExternalStore(subscribeWorkspaceChanges, getActiveWorkspaceId, () => '')
    const initializedWorkspaceRef = useRef(workspaceId)
    useEffect(() => {
        if (initializedWorkspaceRef.current === workspaceId) return
        initializedWorkspaceRef.current = workspaceId
        if (encryptionKey) useVaultStore.getState().initialize().catch(() => {})
    }, [workspaceId, encryptionKey])

    useEffect(() => {
        if (!linkedKeyId || !keys.some(k => k.id === linkedKeyId)) return
        setActiveFilter({ type: 'smart', id: 'all' })
        setSearch('')
        setSelectedId(linkedKeyId)
        if (window.matchMedia('(max-width: 767px)').matches) setMobileDetailId(linkedKeyId)
        setSearchParams(prev => { const next = new URLSearchParams(prev); next.delete('key'); return next }, { replace: true })
    }, [linkedKeyId, keys, setSearchParams])

    useEffect(() => {
        localStorage.setItem(CATEGORY_SORT_KEY, categorySort)
    }, [categorySort])

    useEffect(() => {
        localStorage.setItem(ENTRY_SORT_KEY, entrySort)
    }, [entrySort])

    // Only the list matching the current breakpoint stays enabled, so the hidden
    // virtualizer stops mounting and measuring overscan rows.
    useEffect(() => {
        const query = window.matchMedia('(min-width: 1024px)')
        const update = () => setIsDesktopList(query.matches)
        query.addEventListener('change', update)
        return () => query.removeEventListener('change', update)
    }, [])

    useEffect(() => {
        if (encryptionKey) {
            useProviderStore.getState().hydrateAndRefresh()
        }
    }, [encryptionKey])

    const groupedCounts = useMemo(() => {
        const counts: Record<string, number> = {}
        for (const key of keys) {
            const g = resolveVaultGroup(key.provider, key.group)
            counts[g] = (counts[g] || 0) + 1
        }
        return counts
    }, [keys])

    const sortedGroups = useMemo(() => {
        if (categorySort === 'alpha') return [...VAULT_GROUPS].sort((a, b) => a.localeCompare(b))
        if (categorySort === 'count') return [...VAULT_GROUPS].sort((a, b) => (groupedCounts[b] || 0) - (groupedCounts[a] || 0))
        return VAULT_GROUPS
    }, [categorySort, groupedCounts])

    const expiringKeys = useMemo(() => {
        return keys.filter(k => {
            const h = health[k.id]
            return h?.status === 'active' && h.daysRemaining != null && h.daysRemaining <= 30
        })
    }, [keys, health])

    // Once-per-session nudge when keys are within 30 days of expiry.
    useEffect(() => {
        if (expiringKeys.length === 0) return
        try {
            if (sessionStorage.getItem('aio-vault-expiry-toast-shown') === '1') return
            sessionStorage.setItem('aio-vault-expiry-toast-shown', '1')
        } catch {}
        const n = expiringKeys.length
        toast({
            variant: 'warning',
            title: `${n} key${n !== 1 ? 's' : ''} expiring soon`,
            description: `Renew before they expire to avoid stream interruptions. Filter by "Expiring Soon" to see them.`,
            href: '/vault',
        })
    }, [expiringKeys.length])

    const visibleKeys = useMemo(() => {
        let list = pendingVaultDeletes.size > 0 ? keys.filter(k => !pendingVaultDeletes.has(k.id)) : keys
        if (activeFilter.type === 'group') {
            list = list.filter(k => resolveVaultGroup(k.provider, k.group) === activeFilter.name)
        } else if (activeFilter.id === 'expiring') {
            list = expiringKeys
        } else if (activeFilter.id === 'recent') {
            list = [...list].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 10)
        }
        if (search) {
            const q = search.toLowerCase()
            list = list.filter(k =>
                k.name.toLowerCase().includes(q) ||
                k.provider.toLowerCase().includes(q) ||
                (k.customProviderName || '').toLowerCase().includes(q) ||
                (k.serverUrl || '').toLowerCase().includes(q) ||
                (k.addonUuid || '').toLowerCase().includes(q)
            )
        }
        if (entrySort !== 'default' && !(activeFilter.type === 'smart' && activeFilter.id === 'recent')) {
            list = [...list]
            if (entrySort === 'name-asc') list.sort((a, b) => a.name.localeCompare(b.name))
            else if (entrySort === 'name-desc') list.sort((a, b) => b.name.localeCompare(a.name))
            else if (entrySort === 'updated') list.sort((a, b) => b.updatedAt - a.updatedAt)
        }
        return list
    }, [keys, pendingVaultDeletes, activeFilter, search, expiringKeys, entrySort])

    const selected = useMemo(() => {
        if (selectedId && !pendingVaultDeletes.has(selectedId)) return keys.find(k => k.id === selectedId) ?? null
        return null
    }, [selectedId, keys, pendingVaultDeletes])

    const filterLabel = useMemo(() => {
        if (activeFilter.type === 'group') return activeFilter.name
        return activeFilter.id === 'all' ? 'Vault' : activeFilter.id === 'recent' ? 'Recent' : 'Expiring Soon'
    }, [activeFilter])

    // Both key lists are virtualized: a large vault mounts only the rows in view
    // instead of one button tree per entry, while every row keeps its identity.
    const desktopListRef = useRef<HTMLDivElement>(null)
    const mobileListRef = useRef<HTMLDivElement>(null)
    // Opening a key swaps list for detail in the same scroll box; restart at top.
    useEffect(() => {
        if (mobileDetailId) mobileListRef.current?.scrollTo({ top: 0 })
    }, [mobileDetailId])
    const desktopVirtualizer = useVirtualizer({
        count: visibleKeys.length,
        getScrollElement: () => desktopListRef.current,
        estimateSize: () => 68,
        overscan: 8,
        getItemKey: index => visibleKeys[index]?.id ?? index,
        enabled: isDesktopList,
    })
    const mobileVirtualizer = useVirtualizer({
        count: visibleKeys.length,
        getScrollElement: () => mobileListRef.current,
        estimateSize: () => 61,
        overscan: 8,
        getItemKey: index => visibleKeys[index]?.id ?? index,
        enabled: !isDesktopList,
    })

    // A narrowed filter/search/sort starts the list at the top, before the reveal
    // effect so a linked selection still scrolls its own row into view afterwards.
    useEffect(() => {
        desktopVirtualizer.scrollToOffset(0)
        mobileVirtualizer.scrollToOffset(0)
    }, [activeFilter, search, entrySort, desktopVirtualizer, mobileVirtualizer])

    const focusJumpRef = useRef(0)
    const focusRafRef = useRef(0)
    const focusVirtualRow = (list: { current: HTMLDivElement | null }, index: number) => {
        // Far jumps mount the target row a few frames after the scroll request,
        // so retry briefly; a newer jump supersedes this one via the token.
        const jump = ++focusJumpRef.current
        let attempts = 0
        const tryFocus = () => {
            if (jump !== focusJumpRef.current) return
            const row = list.current?.querySelector<HTMLElement>(`[data-index="${index}"]`)
            if (row) {
                row.focus({ preventScroll: true })
                return
            }
            if (++attempts >= 6) return
            focusRafRef.current = requestAnimationFrame(tryFocus)
        }
        focusRafRef.current = requestAnimationFrame(tryFocus)
    }

    useEffect(() => () => {
        focusJumpRef.current++
        cancelAnimationFrame(focusRafRef.current)
    }, [])

    // Reveal an external selection (/vault?key=) even when the row was never mounted.
    // The list exists only while the filter menu is closed, so latch after a real scroll.
    const revealedSelectionRef = useRef<string | null>(null)
    useEffect(() => {
        if (!selectedId || revealedSelectionRef.current === selectedId) return
        if (!desktopListRef.current) return
        const index = visibleKeys.findIndex(k => k.id === selectedId)
        if (index < 0) return
        desktopVirtualizer.scrollToIndex(index, { align: 'auto' })
        revealedSelectionRef.current = selectedId
    }, [selectedId, visibleKeys, desktopVirtualizer, desktopFilterOpen])

    const handleDesktopKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        const el = event.target as HTMLElement | null
        if (!el || el.isContentEditable || el.closest('input, textarea, select, [role="textbox"], [role="combobox"]')) return
        if (visibleKeys.length === 0) return
        // Arrow from the focused row when it is mounted, so focus and selection
        // cannot diverge after the fallback tab stop moves them apart.
        const row = el.closest<HTMLElement>('[data-index]')
        const focusedIndex = row ? Number(row.dataset.index ?? -1) : -1
        const current = focusedIndex >= 0
            ? focusedIndex
            : (selectedId ? visibleKeys.findIndex(k => k.id === selectedId) : -1)
        let target: number
        if (event.key === 'ArrowDown') target = current < 0 ? 0 : Math.min(visibleKeys.length - 1, current + 1)
        else if (event.key === 'ArrowUp') target = current < 0 ? 0 : Math.max(0, current - 1)
        else if (event.key === 'Home') target = 0
        else if (event.key === 'End') target = visibleKeys.length - 1
        else return
        event.preventDefault()
        const id = visibleKeys[target]?.id
        if (!id) return
        setSelectedId(id)
        revealedSelectionRef.current = id
        desktopVirtualizer.scrollToIndex(target, { align: 'auto' })
        focusVirtualRow(desktopListRef, target)
    }

    const handleMobileKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (visibleKeys.length === 0) return
        const target = event.target as HTMLElement | null
        if (!target || target.isContentEditable || target.closest('input, textarea, select')) return
        const row = target.closest<HTMLElement>('[data-index]')
        if (!row) return
        const current = Number(row.dataset.index ?? -1)
        if (current < 0) return
        let next: number
        if (event.key === 'ArrowDown') next = Math.min(visibleKeys.length - 1, current + 1)
        else if (event.key === 'ArrowUp') next = Math.max(0, current - 1)
        else if (event.key === 'Home') next = 0
        else if (event.key === 'End') next = visibleKeys.length - 1
        else return
        event.preventDefault()
        mobileVirtualizer.scrollToIndex(next, { align: 'auto' })
        focusVirtualRow(mobileListRef, next)
    }

    const desktopActiveIndex = useMemo(() => {
        if (visibleKeys.length === 0) return -1
        if (!selectedId) return 0
        const index = visibleKeys.findIndex(k => k.id === selectedId)
        return index >= 0 ? index : 0
    }, [visibleKeys, selectedId])

    const desktopVirtualItems = desktopVirtualizer.getVirtualItems()
    // Keep one tab stop mounted even when the selected row is scrolled away.
    const desktopTabStopIndex = desktopVirtualItems.some(item => item.index === desktopActiveIndex)
        ? desktopActiveIndex
        : (desktopVirtualItems[0]?.index ?? desktopActiveIndex)
    // One roving tab stop for the mobile listbox, kept mounted when the focused
    // row scrolls away; aria-selected follows actual focus so it is never dead.
    const mobileVirtualItems = mobileVirtualizer.getVirtualItems()
    const mobileTabStopIndex = mobileVirtualItems.some(item => item.index === mobileFocusIndex)
        ? mobileFocusIndex
        : (mobileVirtualItems[0]?.index ?? 0)

    const handleOpenAdd = useCallback(() => {
        setEditingKey(null)
        setIsDialogOpen(true)
    }, [])

    const handleOpenEdit = useCallback((key: VaultKey) => {
        setEditingKey(key)
        setIsDialogOpen(true)
    }, [])

    // Undo window: hide now, commit on expiry. A confirmed delete flushes on
    // pagehide (onUnload commit); other scopes keep the cancel default.
    const confirmDelete = useCallback(async () => {
        const { id, name } = deleteConfirmation
        setDeleteConfirmation({ open: false, id: '', name: '' })
        if (!id || pendingVaultDeletes.has(id)) return
        if (selectedId === id) setSelectedId(null)
        setMobileDetailId(prev => prev === id ? null : prev)
        scheduleUndoable({
            scope: 'vault-delete',
            ids: [id],
            title: `Removing ${name}`,
            onUnload: 'commit',
            commit: async () => {
                await removeKey(id)
                toast({ title: 'Key Removed', description: `${name} has been deleted from your vault.` })
            },
        })
    }, [deleteConfirmation, removeKey, selectedId, pendingVaultDeletes])

    const confirmEraseAll = useCallback(async () => {
        setIsErasing(true)
        try {
            await clearVault()
            toast({ title: 'Vault Cleared', description: 'All vault entries have been erased.' })
            setEraseAllOpen(false)
            setSelectedId(null)
            setMobileDetailId(null)
        } catch (e) {
            toast({ title: 'Failed to clear vault', description: e instanceof Error ? e.message : 'Please try again.', variant: 'destructive' })
        } finally {
            setIsErasing(false)
        }
    }, [clearVault])

    if (vaultError) {
        return (
            <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
                {vaultError}
            </div>
        )
    }

    if (!encryptionKey) {
        return (
            <div className="flex flex-col items-center justify-center py-24 gap-3 text-center">
                <div className="p-3 rounded-full bg-primary/10">
                    <Lock className="h-6 w-6 text-primary" />
                </div>
                <p className="text-sm text-muted-foreground">Unlock to access your vault</p>
                <Button size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => window.location.reload()}>
                    Unlock
                </Button>
            </div>
        )
    }

    if (vaultLoading) {
        return (
            <div className="space-y-4 p-6">
                <div className="flex items-center justify-between">
                    <Skeleton className="h-5 w-48" />
                    <Skeleton className="h-8 w-24" />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                    {Array.from({ length: 6 }).map((_, i) => (
                        <Skeleton key={i} className="h-40 rounded-xl" />
                    ))}
                </div>
            </div>
        )
    }

    const sidebarItem = (
        id: string,
        label: string,
        icon: typeof Cloud,
        count?: number,
        filterType: 'smart' | 'group' = 'smart',
    ) => {
        const isActive = activeFilter.type === filterType && (
            filterType === 'smart' ? (activeFilter as { type: 'smart'; id: SmartFilter }).id === id :
                (activeFilter as { type: 'group'; name: string }).name === id
        )
        const Icon = icon
        return (
            <button
                key={id}
                data-theme-part="nav-item"
                data-state={isActive ? 'active' : 'inactive'}
                onClick={() => {
                    setActiveFilter(filterType === 'smart' ? { type: 'smart', id: id as SmartFilter } : { type: 'group', name: id })
                    setSelectedId(null)
                    setSearch('')
                    setDesktopFilterOpen(false)
                }}
                className={`w-full h-10 px-2.5 rounded-xl flex items-center gap-2.5 text-sm transition-[transform,opacity,box-shadow] border ${
                    isActive
                        ? 'bg-background text-foreground border-border/45 font-semibold shadow-sm'
                        : 'text-foreground/85 border-transparent hover:bg-muted/50'
                }`}
            >
                <span className={cn('flex h-6 w-6 shrink-0 items-center justify-center rounded-lg', isActive ? 'bg-muted/50 text-foreground' : 'bg-muted/35 text-muted-foreground')}>
                    <Icon className="h-3.5 w-3.5" />
                </span>
                <span className="min-w-0 flex-1 truncate text-left font-semibold">{label}</span>
                {count !== undefined && (
                    <span className="text-xs font-bold tabular-nums text-muted-foreground">{count}</span>
                )}
            </button>
        )
    }

    type MobileFilterItem = {
        key: string
        label: string
        icon: typeof Cloud
        count: number
        filter: ActiveFilter
    }

    const mobileSmartFilters: MobileFilterItem[] = [
        { key: 'all', label: 'All', icon: List, count: keys.length, filter: { type: 'smart', id: 'all' } },
        { key: 'recent', label: 'Recent', icon: Clock, count: Math.min(keys.length, 10), filter: { type: 'smart', id: 'recent' } },
        { key: 'expiring', label: 'Expiring Soon', icon: AlertTriangle, count: expiringKeys.length, filter: { type: 'smart', id: 'expiring' } },
    ]

    const mobileGroupFilters: MobileFilterItem[] = sortedGroups.map(g => ({
        key: g,
        label: g,
        icon: GROUP_ICONS[g] || Wrench,
        count: groupedCounts[g] || 0,
        filter: { type: 'group', name: g },
    }))

    const renderMobileMenuItem = (item: MobileFilterItem) => {
        const isActive = item.filter.type === activeFilter.type && (
            item.filter.type === 'smart'
                ? item.filter.id === (activeFilter as { type: 'smart'; id: SmartFilter }).id
                : item.filter.name === (activeFilter as { type: 'group'; name: string }).name
        )
        const Icon = item.icon
        return (
            <button
                key={item.key}
                data-theme-part="nav-item"
                data-state={isActive ? 'active' : 'inactive'}
                onClick={() => {
                    setActiveFilter(item.filter)
                    setSelectedId(null)
                    setMobileDetailId(null)
                    setSearch('')
                    setMobileFilterOpen(false)
                }}
                className={cn(
                    "flex min-h-11 w-full items-center gap-2 rounded-xl border px-2.5 text-sm transition-colors",
                    isActive
                        ? "border-border/45 bg-background text-foreground shadow-sm"
                        : "border-transparent text-foreground/85 hover:border-border/35 hover:bg-muted/45",
                )}
            >
                <span className={cn(
                    "flex h-6 w-6 shrink-0 items-center justify-center rounded-lg",
                    isActive ? "bg-muted/50 text-foreground" : "bg-muted/35 text-muted-foreground"
                )}>
                    <Icon className="h-3.5 w-3.5" />
                </span>
                <span className="min-w-0 flex-1 truncate text-left font-semibold">{item.label}</span>
                <span className="text-xs font-bold tabular-nums text-muted-foreground">{item.count}</span>
            </button>
        )
    }

    return (
        <div className="flex flex-col gap-4">
            {saveFailed && (
                <div data-theme-part="panel" data-theme-tone="status" className="flex items-center gap-2 rounded-xl border border-warning/40 bg-warning/10 px-4 py-2.5 text-sm text-warning">
                    <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                        <line x1="12" y1="9" x2="12" y2="13" />
                        <line x1="12" y1="17" x2="12.01" y2="17" />
                    </svg>
                    <span>Vault changes may not have been saved. Try the action again.</span>
                </div>
            )}
        <div className="flex flex-col lg:flex-row gap-6 lg:h-[calc(100vh-16rem)] lg:min-h-[500px]">
            {/* Desktop Notes-style layout: navigation on the left, details on the right. */}
            <div className="hidden lg:flex gap-6 h-full w-full">
                <section data-theme-part="card" className="flex w-[300px] shrink-0 flex-col overflow-hidden rounded-2xl border border-border/40 bg-card shadow-sm">
                    {desktopFilterOpen ? (
                        <>
                            <div className="flex items-center gap-2 px-5 pt-5 pb-4 shrink-0">
                                <div className="flex-1 min-w-0">
                                    <h1 className="text-page-title">Vault</h1>
                                    <p className="text-xs text-muted-foreground mt-0.5">{formatEntryCount(keys.length)}</p>
                                </div>
                                <Button size="sm" onClick={handleOpenAdd} className="phone-target gap-1.5">
                                    <Plus className="w-3 h-3" strokeWidth={2.5} /> Add
                                </Button>
                            </div>

                            <div className="flex-1 overflow-y-auto px-4 pb-4">
                                <div className="space-y-6">
                                    <div>
                                        <Tooltip content="Quick filters for your vault entries" side="top">
                                            <div className="px-1 pb-1 text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground cursor-help">Smart</div>
                                        </Tooltip>
                                        <div className="space-y-0.5">
                                            {sidebarItem('all', 'All', List, keys.length)}
                                            {sidebarItem('recent', 'Recent', Clock, Math.min(keys.length, 10))}
                                            {sidebarItem('expiring', 'Expiring Soon', AlertTriangle, expiringKeys.length)}
                                        </div>
                                    </div>

                                    <div>
                                        <div className="flex items-center justify-between px-1 pb-1">
                                            <Tooltip content="Filter by provider type" side="top">
                                                <span className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground cursor-help">Categories</span>
                                            </Tooltip>
                                            <Tooltip content={categorySort === 'default' ? 'Default order' : categorySort === 'alpha' ? 'Alphabetical' : 'By count'} side="top">
                                                <button
                                                    data-theme-part="button"
                                                    onClick={() => setCategorySort(s => s === 'default' ? 'alpha' : s === 'alpha' ? 'count' : 'default')}
                                                    className="-my-2 inline-flex min-h-[44px] min-w-[44px] items-center justify-center text-muted-foreground hover:text-foreground transition-colors sm:min-h-[28px] sm:min-w-[28px]"
                                                    aria-label="Toggle category sort"
                                                >
                                                    {categorySort === 'default' ? <ArrowUpDown className="h-3.5 w-3.5" /> : categorySort === 'alpha' ? <ArrowDownAZ className="h-3.5 w-3.5" /> : <Hash className="h-3.5 w-3.5" />}
                                                </button>
                                            </Tooltip>
                                        </div>
                                        <div className="space-y-0.5">
                                            {sortedGroups.map(g => {
                                                const Icon = GROUP_ICONS[g] || Wrench
                                                return sidebarItem(g, g, Icon, groupedCounts[g] || 0, 'group')
                                            })}
                                        </div>
                                    </div>
                                </div>
                            </div>

                            <div data-theme-part="toolbar" className="mt-auto border-t border-border/40 px-4 py-3 shrink-0">
                                <Tooltip content="Sync subscription status from all providers" side="top">
                                    <Button
                                        variant="ghost"
                                        onClick={() => useProviderStore.getState().forceRefreshAll()}
                                        disabled={isRefreshing}
                                        className="w-full justify-start gap-2 text-xs text-muted-foreground hover:text-foreground"
                                    >
                                        <AnimatedRefreshIcon isRefreshing={isRefreshing} className="w-3.5 h-3.5" />
                                        Refresh All
                                    </Button>
                                </Tooltip>
                                <Tooltip content="Erase every vault entry" side="top">
                                    <Button
                                        variant="ghost"
                                        onClick={() => setEraseAllOpen(true)}
                                        disabled={keys.length === 0}
                                        className="w-full justify-start gap-2 text-xs text-muted-foreground hover:text-destructive"
                                    >
                                        <Trash2 className="w-3.5 h-3.5" />
                                        Erase All
                                    </Button>
                                </Tooltip>
                            </div>
                        </>
                    ) : (
                        <>
                            <div className="flex items-center gap-3 border-b border-border/40 px-5 pt-5 pb-4 shrink-0">
                                <Button
                                    variant="outline"
                                    size="sm"
                                    className="surface-raised h-8 shrink-0 gap-1.5 rounded-full px-2.5 text-xs font-medium hover:brightness-110"
                                    onClick={() => {
                                        setDesktopFilterOpen(true)
                                        setSelectedId(null)
                                        setSearch('')
                                    }}
                                >
                                    <ChevronLeft className="h-4 w-4" />
                                    Back
                                </Button>
                                <div className="min-w-0 flex-1">
                                    <h2 className="break-words text-page-title leading-tight">{filterLabel}</h2>
                                    <p className="text-xs text-muted-foreground">{formatEntryCount(visibleKeys.length)}</p>
                                </div>
                                <Button size="sm" onClick={handleOpenAdd} className="phone-target gap-1.5">
                                    <Plus className="w-3 h-3" strokeWidth={2.5} /> Add
                                </Button>
                            </div>

                            <VaultSearchSort
                                search={search}
                                setSearch={setSearch}
                                entrySort={entrySort}
                                setEntrySort={setEntrySort}
                                className="px-5 pt-4 pb-3 border-b border-border/40 shrink-0"
                                inputClassName="hover:border-border transition-colors"
                            />

                            <div ref={desktopListRef} onKeyDown={handleDesktopKeyDown} className="flex-1 overflow-y-auto">
                                {visibleKeys.length === 0 && keys.length === 0 ? (
                                    <VaultEmptyState onAdd={handleOpenAdd} />
                                ) : visibleKeys.length === 0 ? (
                                    <div className="px-6 py-12 text-center text-xs text-muted-foreground">
                                        {search ? 'No entries match your search.' : 'No entries in this group.'}
                                    </div>
                                ) : (
                                    <div role="listbox" aria-label="Vault entries" style={{ height: desktopVirtualizer.getTotalSize(), position: 'relative' }}>
                                        {desktopVirtualItems.map(vItem => {
                                            const k = visibleKeys[vItem.index]
                                            if (!k) return null
                                            const isSelected = selected?.id === k.id
                                            const h = health[k.id]
                                            const providerLabel = getCompactProviderLabel(k)
                                            const isExpiring = h?.status === 'active' && h.daysRemaining != null && h.daysRemaining <= 30
                                            return (
                                                <button
                                                    key={vItem.key}
                                                    ref={desktopVirtualizer.measureElement}
                                                    data-index={vItem.index}
                                                    data-theme-part="nav-item"
                                                    data-state={isSelected ? 'active' : 'inactive'}
                                                    role="option"
                                                    aria-selected={isSelected}
                                                    tabIndex={vItem.index === desktopTabStopIndex ? 0 : -1}
                                                    aria-setsize={visibleKeys.length}
                                                    aria-posinset={vItem.index + 1}
                                                    onClick={() => setSelectedId(k.id)}
                                                    style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${vItem.start}px)` }}
                                                    className={cn(
                                                        "w-full text-left px-5 py-3.5 flex items-center gap-4 border-b border-l-2 border-border/40 transition-colors",
                                                        isSelected ? 'border-l-border bg-muted/45' : 'border-l-transparent hover:bg-muted/40'
                                                    )}
                                                >
                                                    <ProviderTile k={k} size={38} />
                                                    <div className="flex-1 min-w-0">
                                                        <div className={`text-sm truncate ${isSelected ? 'font-semibold' : 'font-medium'}`}>
                                                            {k.name}
                                                        </div>
                                                        <div className="text-xs text-muted-foreground truncate flex items-center gap-1.5">
                                                            <StatusDot status={h?.status} daysRemaining={h?.daysRemaining} />
                                                            {providerLabel && (
                                                                <>
                                                                    <span>{providerLabel}</span>
                                                                    <span>·</span>
                                                                </>
                                                            )}
                                                            <span>{getTimeAgo(new Date(k.updatedAt))}</span>
                                                            {isExpiring && (
                                                                <>
                                                                    <span>·</span>
                                                                    <span className="text-warning font-semibold">Rotate soon</span>
                                                                </>
                                                            )}
                                                        </div>
                                                    </div>
                                                </button>
                                            )
                                        })}
                                    </div>
                                )}
                            </div>
                        </>
                    )}
                </section>

                <section data-theme-part="card" className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-border/40 bg-card shadow-sm">
                    {selected ? (
                        <KeyDetailPanel
                            key={selected.id}
                            keyData={selected}
                            health={health[selected.id]}
                            onEdit={() => handleOpenEdit(selected)}
                            onDelete={() => setDeleteConfirmation({ open: true, id: selected.id, name: selected.name })}
                            isRefreshing={isRefreshing}
                            onRefresh={() => { void refreshProvider(selected.id, false, true) }}
                        />
                    ) : (
                        <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
                            <Shield className="h-12 w-12 text-muted-foreground/30" />
                            <div className="space-y-1">
                                <p className="text-sm font-semibold text-muted-foreground/70">Select an entry to view details</p>
                                <p className="max-w-sm text-xs text-muted-foreground/60">
                                    Choose a vault entry from the navigation list to reveal, rotate, or edit its key information.
                                </p>
                            </div>
                            <Button size="sm" onClick={handleOpenAdd} className="phone-target gap-1.5">
                                <Plus className="h-3.5 w-3.5" /> Add Entry
                            </Button>
                        </div>
                    )}
                </section>
            </div>

            {/* Mobile/Tablet layout */}
            <div data-theme-part="card" className="lg:hidden flex flex-col flex-1 min-h-0 bg-card border border-border/40 rounded-2xl shadow-sm overflow-hidden relative">
                <div className="px-4 pt-4 pb-3 flex items-center gap-2 border-b border-border shrink-0">
                    {!mobileFilterOpen && (
                        <Button
                            variant="outline"
                            size="sm"
                            className="surface-raised h-8 shrink-0 gap-1.5 rounded-full px-2.5 text-xs font-medium hover:brightness-110"
                            onClick={() => {
                                if (mobileDetailId) {
                                    setMobileDetailId(null)
                                } else {
                                    setMobileFilterOpen(true)
                                    setSearch('')
                                }
                            }}
                            aria-label={mobileDetailId ? "Back to key list" : "Back to vault menu"}
                        >
                            <ChevronLeft className="h-4 w-4" />
                            <span className="hidden min-[360px]:inline">Back</span>
                        </Button>
                    )}
                    <div className="flex-1 min-w-0">
                        <div className="min-w-0">
                            <h2 className="break-words text-page-title leading-tight">
                                {mobileDetailId
                                    ? 'Key Details'
                                    : mobileFilterOpen
                                        ? 'Vault'
                                        : filterLabel}
                            </h2>
                            {!mobileDetailId && (
                                <span className="text-xs text-muted-foreground">
                                    {mobileFilterOpen
                                        ? formatEntryCount(keys.length)
                                        : formatEntryCount(visibleKeys.length)}
                                </span>
                            )}
                        </div>
                    </div>
                    {!mobileDetailId && (
                        <Button size="sm" onClick={handleOpenAdd} className="phone-target gap-1.5 px-2.5">
                            <Plus className="w-3 h-3" strokeWidth={2.5} />
                            <span className="hidden min-[360px]:inline">Add</span>
                        </Button>
                    )}
                </div>

                {!mobileFilterOpen && !mobileDetailId && (
                    <VaultSearchSort
                        search={search}
                        setSearch={setSearch}
                        entrySort={entrySort}
                        setEntrySort={setEntrySort}
                        className="px-4 pt-3 pb-2 border-b border-border/40 shrink-0"
                    />
                )}

                <div ref={mobileListRef} onKeyDown={handleMobileKeyDown} className="flex-1 overflow-y-auto">
                    {mobileFilterOpen ? (
                        <div className="space-y-5 p-4">
                            <div className="space-y-1">
                                <Tooltip content="Quick filters for your vault entries" side="top">
                                    <div className="px-1 pb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground cursor-help">Smart</div>
                                </Tooltip>
                                {mobileSmartFilters.map(renderMobileMenuItem)}
                            </div>
                            <div className="space-y-1 border-t border-border/35 pt-4">
                                <div className="flex items-center justify-between px-1 pb-1">
                                    <Tooltip content="Filter by provider type" side="top">
                                        <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground cursor-help">Categories</span>
                                    </Tooltip>
                                    <Tooltip content={categorySort === 'default' ? 'Default order' : categorySort === 'alpha' ? 'Alphabetical' : 'By count'} side="top">
                                        <button
                                            data-theme-part="button"
                                            onClick={() => setCategorySort(s => s === 'default' ? 'alpha' : s === 'alpha' ? 'count' : 'default')}
                                            className="-my-2 inline-flex min-h-[44px] min-w-[44px] items-center justify-center text-muted-foreground hover:text-foreground transition-colors sm:min-h-[28px] sm:min-w-[28px]"
                                            aria-label="Toggle category sort"
                                        >
                                            {categorySort === 'default' ? <ArrowUpDown className="h-3.5 w-3.5" /> : categorySort === 'alpha' ? <ArrowDownAZ className="h-3.5 w-3.5" /> : <Hash className="h-3.5 w-3.5" />}
                                        </button>
                                    </Tooltip>
                                </div>
                                {mobileGroupFilters.map(renderMobileMenuItem)}
                            </div>
                            <Tooltip content="Sync subscription status from all providers" side="top">
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => useProviderStore.getState().forceRefreshAll()}
                                    disabled={isRefreshing}
                                    className="min-h-11 w-full justify-start gap-2 text-xs text-muted-foreground"
                                >
                                    <AnimatedRefreshIcon isRefreshing={isRefreshing} className="h-3.5 w-3.5" />
                                    Refresh All
                                </Button>
                            </Tooltip>
                            <Tooltip content="Erase every vault entry" side="top">
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => setEraseAllOpen(true)}
                                    disabled={keys.length === 0}
                                    className="min-h-11 w-full justify-start gap-2 text-xs text-muted-foreground hover:text-destructive"
                                >
                                    <Trash2 className="h-3.5 w-3.5" />
                                    Erase All
                                </Button>
                            </Tooltip>
                        </div>
                    ) : mobileDetailId ? (
                        <div className="relative scroll-mt-2">
                            {(() => {
                                const k = keys.find(k => k.id === mobileDetailId)
                                if (!k) return null
                                return (
                                    <KeyDetailPanel
                                        key={k.id}
                                        keyData={k}
                                        health={health[k.id]}
                                        onEdit={() => { handleOpenEdit(k); setMobileDetailId(null) }}
                                        onDelete={() => { setDeleteConfirmation({ open: true, id: k.id, name: k.name }); setMobileDetailId(null) }}
                                        isRefreshing={isRefreshing}
                                        onRefresh={() => { void refreshProvider(k.id, false, true) }}
                                    />
                                )
                            })()}
                        </div>
                    ) : visibleKeys.length === 0 ? (
                        <div className="px-6 py-12 text-center text-xs text-muted-foreground">
                            {search ? 'No entries match your search.' : 'No entries in this group.'}
                        </div>
                    ) : (
                        <div role="listbox" aria-label="Vault entries" style={{ height: mobileVirtualizer.getTotalSize(), position: 'relative' }}>
                            {mobileVirtualItems.map(vItem => {
                                const k = visibleKeys[vItem.index]
                                if (!k) return null
                                const h = health[k.id]
                                const providerLabel = getCompactProviderLabel(k)
                                const isExpiring = h?.status === 'active' && h.daysRemaining != null && h.daysRemaining <= 30
                                return (
                                    <button
                                        key={vItem.key}
                                        ref={mobileVirtualizer.measureElement}
                                        data-index={vItem.index}
                                        data-theme-part="button"
                                        role="option"
                                        aria-selected={vItem.index === mobileFocusIndex}
                                        tabIndex={vItem.index === mobileTabStopIndex ? 0 : -1}
                                        onFocus={() => setMobileFocusIndex(vItem.index)}
                                        aria-setsize={visibleKeys.length}
                                        aria-posinset={vItem.index + 1}
                                        onClick={() => setMobileDetailId(k.id)}
                                        style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${vItem.start}px)` }}
                                        className="w-full text-left px-4 py-3 flex items-center gap-3 border-b border-border/40 hover:bg-muted/40 transition-colors"
                                    >
                                        <ProviderTile k={k} size={36} />
                                        <div className="flex-1 min-w-0">
                                            <div className="text-sm font-medium truncate">{k.name}</div>
                                            <div className="text-xs text-muted-foreground flex min-w-0 items-center gap-1.5 mt-0.5">
                                                <StatusDot status={h?.status} daysRemaining={h?.daysRemaining} />
                                                {providerLabel && (
                                                    <>
                                                        <span className="truncate">{providerLabel}</span>
                                                        <span>·</span>
                                                    </>
                                                )}
                                                <span className={cn("shrink-0", providerLabel ? "hidden min-[380px]:inline" : "inline")}>{getTimeAgo(new Date(k.updatedAt))}</span>
                                                {isExpiring && <span className="shrink-0 text-warning font-semibold">· Rotate soon</span>}
                                            </div>
                                        </div>
                                    </button>
                                )
                            })}
                        </div>
                    )}
                </div>
            </div>

            {vaultDialogSeen && (
                <Suspense fallback={null}>
                    <VaultKeyDialog
                        open={isDialogOpen}
                        onOpenChange={setIsDialogOpen}
                        editingKey={editingKey}
                        defaultGroup={activeFilter.type === 'group' ? activeFilter.name : undefined}
                    />
                </Suspense>
            )}
            <ConfirmationDialog
                open={deleteConfirmation.open}
                onOpenChange={(open) => setDeleteConfirmation(prev => ({ ...prev, open }))}
                title="Remove Key"
                description={`Remove "${deleteConfirmation.name}" from your vault? You can undo right after confirming.`}
                confirmText="Remove"
                isDestructive={true}
                onConfirm={confirmDelete}
            />
            <ConfirmationDialog
                open={eraseAllOpen}
                onOpenChange={setEraseAllOpen}
                title="Erase All Entries"
                description={`Are you sure you want to erase all ${keys.length} vault entries? This cannot be undone.`}
                confirmText="Erase All"
                isDestructive={true}
                isLoading={isErasing}
                disabled={keys.length === 0}
                onConfirm={confirmEraseAll}
            />
        </div>
        </div>
    )
}
