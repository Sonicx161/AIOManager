import { useAccountStore } from '@/store/accountStore'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Button } from '@/components/ui/button'
import { getTimeAgo, normalizeAddonUrl } from '@/lib/utils'
import { maskSecretUrl } from '@/lib/mask-secret-url'
import { Plus, Trash2, RefreshCw, Clock } from 'lucide-react'
import { useMemo } from 'react'
import { AddonIcon } from '@/components/ui/addon-icon'

interface AddonChangelogProps {
    accountId?: string
}

/** Quiet sentence-case action chip, the same chip for every action. */
const ACTION_CHIP_LABEL: Record<string, string> = {
    installed: 'Added',
    removed: 'Removed',
    replaced: 'Replaced',
    updated: 'Updated',
}

export function AddonChangelog({ accountId }: AddonChangelogProps) {
    const changelog = useAccountStore((state) => state.changelog)
    const accounts = useAccountStore((state) => state.accounts)
    const clearChangelog = useAccountStore((state) => state.clearChangelog)

    const filteredChangelog = useMemo(() => {
        if (!accountId) return changelog
        const account = accounts.find((candidate) => candidate.id === accountId)
        const installedUrls = new Set(
            (account?.addons || []).map((addon) => normalizeAddonUrl(addon.transportUrl))
        )
        return changelog.filter((entry) => {
            if (entry.accountId !== accountId) return false
            if (!entry.addonUrl || entry.action === 'removed') return true
            return installedUrls.has(normalizeAddonUrl(entry.addonUrl))
        })
    }, [changelog, accountId, accounts])

    const getAccountName = (id: string) => accounts.find(a => a.id === id)?.name || 'Unknown'
    const resolveEntryAddon = (entry: typeof filteredChangelog[number]) => {
        if (!entry.addonUrl && !entry.addonId) return null
        const account = accounts.find((candidate) => candidate.id === entry.accountId)
        if (!account) return null
        const normalizedEntryUrl = entry.addonUrl ? normalizeAddonUrl(entry.addonUrl) : null
        if (normalizedEntryUrl) {
            const byUrl = account.addons.find((addon) => normalizeAddonUrl(addon.transportUrl) === normalizedEntryUrl)
            if (byUrl) return byUrl
        }
        if (entry.addonId) {
            const byId = account.addons.find((addon) => addon.manifest?.id === entry.addonId)
            if (byId) return byId
        }
        return null
    }

    return (
        <div data-theme-part="panel" className="min-w-0 rounded-2xl border border-border/40 bg-card/30 shadow-sm">
            <div data-theme-part="tab-workspace-header" className="flex flex-wrap items-center justify-between gap-3 rounded-t-2xl border-b border-border/40 bg-card/70 px-4 py-3 sm:px-5">
                <div className="min-w-0">
                    <h3 className="flex items-center gap-2 text-base font-semibold sm:text-lg">
                        <Clock className="h-5 w-5 shrink-0" />
                        {accountId ? 'Account Changelog' : 'Changelog'}
                    </h3>
                    <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">Updates, installs and removals</p>
                </div>
                {filteredChangelog.length > 0 && (
                    <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 shrink-0 rounded-full text-xs text-muted-foreground hover:text-foreground"
                        onClick={() => clearChangelog(accountId)}
                    >
                        Clear
                    </Button>
                )}
            </div>
            <div className="p-3 sm:p-4">
            {/* Radix renders the viewport content as display:table, which lets long rows widen past the card. */}
            <ScrollArea className="max-h-[calc(100vh-12rem)] min-h-[200px] [&_[data-radix-scroll-area-viewport]>div]:block!">
                {filteredChangelog.length === 0 ? (
                    <div className="flex flex-col items-center justify-center py-16 text-center gap-3 h-full">
                        <div style={{
                            width: '48px', height: '48px', borderRadius: '50%',
                            background: 'hsl(var(--muted) / 0.4)',
                            display: 'flex', alignItems: 'center', justifyContent: 'center'
                        }}>
                            <Clock className="h-5 w-5 text-muted-foreground opacity-40" />
                        </div>
                        <p className="text-sm text-muted-foreground">No changes recorded yet</p>
                        <p className="text-[10px] tracking-[0.05em] text-muted-foreground/60">
                            Updates, installs and removals will appear here
                        </p>
                    </div>
                ) : (
                    <div className="flex flex-col divide-y divide-border/25">
                        {filteredChangelog.map((entry) => {
                            const currentAddon = resolveEntryAddon(entry)
                            const addonName = currentAddon?.metadata?.customName || entry.addonName
                            const addonLogo = currentAddon?.metadata?.customLogo || entry.addonLogo
                            return (
                            <div key={entry.id} className="flex items-center justify-between gap-3 rounded-xl px-1.5 py-2.5 text-sm transition-colors hover:bg-muted/25">
                                <div className="flex min-w-0 items-center gap-3">
                                    <div className="relative shrink-0">
                                        <AddonIcon
                                            name={addonName}
                                            logo={addonLogo}
                                            className="h-8 w-8"
                                            textClassName="text-xs"
                                            imageClassName="p-0.5"
                                        />
                                        <div className={`absolute -bottom-1 -right-1 z-20 p-0.5 rounded-full ring-2 ring-background ${entry.action === 'installed' ? 'bg-success text-white' :
                                            entry.action === 'removed' ? 'bg-destructive text-white' :
                                                entry.action === 'replaced' ? 'bg-warning text-white' : 'bg-primary text-primary-foreground'
                                            }`}>
                                            {entry.action === 'installed' ? <Plus className="h-2.5 w-2.5" /> :
                                                entry.action === 'removed' ? <Trash2 className="h-2.5 w-2.5" /> :
                                                    <RefreshCw className="h-2.5 w-2.5" />}
                                        </div>
                                    </div>
                                    <div className="min-w-0">
                                        <div className="flex items-center gap-2 mb-0.5">
                                            <p className="font-semibold truncate leading-snug">
                                                {addonName}
                                            </p>
                                            <span data-theme-part="badge" className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-semibold leading-snug text-muted-foreground">
                                                {ACTION_CHIP_LABEL[entry.action] ?? entry.action}
                                            </span>
                                        </div>
                                        <p className="text-xs text-muted-foreground">
                                            {entry.action === 'installed' ? 'Newly installed' : entry.action === 'removed' ? 'Removed from account' : entry.action === 'replaced' ? 'URL replaced' : 'Updated to latest'}
                                            {!accountId && ` • ${getAccountName(entry.accountId)}`}
                                        </p>
                                        {entry.action === 'replaced' && entry.oldAddonUrl && entry.newAddonUrl && (
                                            <p className="mt-0.5 min-w-0 max-w-full truncate font-mono text-[11px] text-muted-foreground/70">
                                                {maskSecretUrl(entry.oldAddonUrl)} {'->'} {maskSecretUrl(entry.newAddonUrl)}
                                            </p>
                                        )}
                                        {entry.addonUrl && (
                                            <p className="mt-0.5 min-w-0 max-w-full truncate font-mono text-[11px] text-muted-foreground/70">
                                                {maskSecretUrl(entry.addonUrl)}
                                            </p>
                                        )}
                                    </div>
                                </div>
                                <span className="shrink-0 pt-1 text-xs font-medium text-muted-foreground">
                                    {getTimeAgo(new Date(entry.timestamp))}
                                </span>
                            </div>
                        )})}
                    </div>
                )}
            </ScrollArea>
            </div>
        </div>
    )
}
