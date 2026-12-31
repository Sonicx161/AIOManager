import { useEffect, useMemo, useState } from 'react'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { AccountAvatar } from '@/components/accounts/AccountAvatar'
import { Copy, Loader2 } from 'lucide-react'
import { useAccountStore } from '@/store/accountStore'
import { useMaskedAccountLabel } from '@/hooks/useMaskedAccountLabel'
import { toast } from '@/hooks/use-toast'
import { copyToClipboard as copyText } from '@/lib/clipboard'
import { buildAccountAddonDiff, type AccountAddonDiff, type AddonCollectionDiff, type AddonCollectionDiffRow } from '@/lib/addon-collection-diff'
import type { Account } from '@/types/account'

type DiffRow = AddonCollectionDiffRow | AddonCollectionDiff['unchangedRows'][number]

interface AccountAddonDiffDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialAccountId?: string
}

function DiffSection({
  title,
  rows,
  emptyText,
  syncLabel,
  onCopy,
  onSync,
  syncing,
}: {
  title: string
  rows: DiffRow[]
  emptyText: string
  syncLabel?: string
  onCopy: (rows: DiffRow[]) => void
  onSync?: (rows: DiffRow[]) => void
  syncing: boolean
}) {
  return (
    <div data-theme-part="panel" className="surface-card rounded-2xl p-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
          {title} ({rows.length})
        </span>
        {rows.length > 0 && (
          <div className="flex shrink-0 items-center gap-1.5">
            {syncLabel && onSync && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={syncing}
                onClick={() => onSync(rows)}
                className="surface-raised phone-target h-8 gap-1.5 rounded-full px-2.5 text-xs"
              >
                {syncing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {syncLabel}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onCopy(rows)}
              className="surface-raised phone-target h-8 gap-1.5 rounded-full px-2.5 text-xs"
            >
              <Copy className="h-3.5 w-3.5" />
              Copy list
            </Button>
          </div>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{emptyText}</p>
      ) : (
        <div className="space-y-1.5">
          {rows.map(row => (
            <div key={row.key} className="surface-well flex items-center gap-2.5 rounded-xl px-3 py-2">
              {row.logo && <img src={row.logo} alt="" className="h-6 w-6 shrink-0 rounded-md object-contain" />}
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{row.name}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// Both account selects live in this child so the per-account option element
// work only runs while the dialog content is actually mounted (open, plus
// the shared Dialog exit window). While closed the Dialog renders nothing,
// so this component never executes and parent renders skip the discarded
// 2 x N select item builds entirely.
function AccountDiffSelects({
  accounts,
  maskedLabel,
  accountAId,
  accountBId,
  onAccountAChange,
  onAccountBChange,
}: {
  accounts: Account[]
  maskedLabel: ReturnType<typeof useMaskedAccountLabel>
  accountAId: string
  accountBId: string
  onAccountAChange: (v: string) => void
  onAccountBChange: (v: string) => void
}) {
  const renderAccountSelect = (id: string, label: string, value: string, onChange: (v: string) => void) => (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value || undefined} onValueChange={onChange}>
        <SelectTrigger id={id} aria-label={label} className="surface-raised phone-target h-11 w-full rounded-xl px-3 text-sm">
          <SelectValue placeholder="Select account" />
        </SelectTrigger>
        <SelectContent>
          {accounts.map(account => (
            <SelectItem key={account.id} value={account.id}>
              <span className="flex min-w-0 items-center gap-2">
                <AccountAvatar account={account} size="xs" showStatus={false} />
                <span className="truncate">{maskedLabel(account)}</span>
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      {renderAccountSelect('diff-account-a', 'Account A', accountAId, onAccountAChange)}
      {renderAccountSelect('diff-account-b', 'Account B', accountBId, onAccountBChange)}
    </div>
  )
}

export function AccountAddonDiffDialog({ open, onOpenChange, initialAccountId }: AccountAddonDiffDialogProps) {
  const accounts = useAccountStore(s => s.accounts)
  const maskedLabel = useMaskedAccountLabel()
  const [accountAId, setAccountAId] = useState('')
  const [accountBId, setAccountBId] = useState('')
  const [syncing, setSyncing] = useState(false)

  // Seed picks only when the dialog opens; later account updates must not
  // reset the compare, so read the store directly instead of depending on it.
  useEffect(() => {
    if (!open) return
    const current = useAccountStore.getState().accounts
    const first = initialAccountId && current.some(a => a.id === initialAccountId)
      ? initialAccountId
      : current[0]?.id ?? ''
    const second = current.find(a => a.id !== first)?.id ?? ''
    setAccountAId(first)
    setAccountBId(second)
  }, [open, initialAccountId])

  // Fall back only when a picked account was actually deleted.
  useEffect(() => {
    if (accountAId && !accounts.some(a => a.id === accountAId)) {
      setAccountAId(accounts.find(a => a.id !== accountBId)?.id ?? accounts[0]?.id ?? '')
    }
    if (accountBId && !accounts.some(a => a.id === accountBId)) {
      setAccountBId(accounts.find(a => a.id !== accountAId)?.id ?? '')
    }
  }, [accounts, accountAId, accountBId])

  const accountA = accounts.find(a => a.id === accountAId)
  const accountB = accounts.find(a => a.id === accountBId)
  const diff: AccountAddonDiff | null = useMemo(() => {
    if (!accountA || !accountB || accountA.id === accountB.id) return null
    return buildAccountAddonDiff(accountA.addons ?? [], accountB.addons ?? [])
  }, [accountA, accountB])

  const copyList = async (rows: DiffRow[]) => {
    const ok = await copyText(rows.map(row => row.name).join('\n'))
    if (!ok) {
      toast({ title: 'Copy failed', description: 'Could not copy the list to the clipboard.', variant: 'destructive' })
      return
    }
    toast({ title: 'List copied', description: `${rows.length} addon${rows.length !== 1 ? 's' : ''} copied to clipboard.` })
  }

  const syncMissing = async (rows: DiffRow[], target: { id: string; name: string }) => {
    setSyncing(true)
    let ok = 0
    try {
      for (const row of rows) {
        try {
          await useAccountStore.getState().installAddonToAccount(target.id, row.transportUrl, row.metadata)
          ok += 1
        } catch {
          // Keep going: one failed install should not block the rest.
        }
      }
      toast({
        title: ok === rows.length ? 'Addons synced' : 'Sync finished with errors',
        description: `${ok} of ${rows.length} addons copied to ${target.name}.`,
        variant: ok === rows.length ? undefined : 'destructive',
      })
    } finally {
      setSyncing(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="px-6 pb-3 pt-6 pr-16 sm:pr-12">
          <DialogTitle>Compare accounts</DialogTitle>
          <DialogDescription>Compare installed addons side-by-side and optionally copy missing ones over.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 overflow-y-auto px-6 pb-6">
          <AccountDiffSelects
            accounts={accounts}
            maskedLabel={maskedLabel}
            accountAId={accountAId}
            accountBId={accountBId}
            onAccountAChange={setAccountAId}
            onAccountBChange={setAccountBId}
          />

          {!diff ? (
            <p className="text-sm text-muted-foreground">Pick two different accounts to compare.</p>
          ) : (
            <div className="space-y-3">
              <DiffSection
                title={`Only in ${maskedLabel(accountA!)}`}
                rows={diff.onlyInA}
                emptyText="Nothing is only in this account."
                syncLabel="Sync missing to other"
                onCopy={copyList}
                syncing={syncing}
                onSync={rows => accountB && syncMissing(rows, { id: accountB.id, name: maskedLabel(accountB) })}
              />
              <DiffSection
                title={`Only in ${maskedLabel(accountB!)}`}
                rows={diff.onlyInB}
                emptyText="Nothing is only in this account."
                syncLabel="Sync missing to other"
                onCopy={copyList}
                syncing={syncing}
                onSync={rows => accountA && syncMissing(rows, { id: accountA.id, name: maskedLabel(accountA) })}
              />
              <DiffSection
                title="Different config or version"
                rows={diff.different}
                emptyText="Shared addons match."
                onCopy={copyList}
                syncing={syncing}
              />
              <DiffSection
                title="In both"
                rows={diff.inBoth}
                emptyText="No shared addons."
                onCopy={copyList}
                syncing={syncing}
              />
              {diff.orderChanged && (
                <p className="text-xs text-muted-foreground">Same addons, different order.</p>
              )}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
