import { Button } from '@/components/ui/button'
import { AccountSelect } from '@/components/accounts/AccountSelect'
import { cn } from '@/lib/utils'
import { Check, Loader2, UserPlus } from 'lucide-react'
import type { Account } from '@/types/account'

interface AddToAccountPickerProps {
    id: string
    accounts: Account[]
    selectedAccountId: string
    onSelectedAccountChange: (accountId: string) => void
    addedAccountIds: Set<string>
    addingAccountId: string | null
    onAdd: (accountId: string) => void
}

/**
 * Shared "Add to Account" picker for single-user addon creation flows.
 * Choosing an account only selects it; the explicit button performs the
 * install. The primary (not-yet-added) button keeps the theme accent,
 * while the completed state is neutral but fully readable.
 */
export function AddToAccountPicker({
    id,
    accounts,
    selectedAccountId,
    onSelectedAccountChange,
    addedAccountIds,
    addingAccountId,
    onAdd,
}: AddToAccountPickerProps) {
    const selectedAccount = accounts.find(a => a.id === selectedAccountId)
    const isAdded = !!selectedAccount && addedAccountIds.has(selectedAccount.id)
    const isAdding = !!addingAccountId

    return (
        <div className="pt-3 border-t border-border/30 space-y-2.5">
            <label htmlFor={id} className="block text-xs font-medium text-muted-foreground uppercase">Add to Account</label>
            <AccountSelect
                id={id}
                ariaLabel="Add to Account"
                accounts={accounts}
                value={selectedAccountId}
                onValueChange={onSelectedAccountChange}
                placeholder="Choose an account"
                disabled={isAdding}
                getBadge={account => (addedAccountIds.has(account.id) ? 'Added' : undefined)}
            />
            <Button
                type="button"
                data-theme-part="button"
                variant={isAdded ? 'secondary' : 'default'}
                onClick={() => { if (selectedAccount && !isAdded && !isAdding) onAdd(selectedAccount.id) }}
                disabled={!selectedAccount || isAdded || isAdding}
                className={cn(
                    'w-full min-h-11 gap-2 rounded-xl text-xs font-semibold',
                    isAdded && 'disabled:opacity-100 disabled:cursor-default text-foreground'
                )}
            >
                {isAdding ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : isAdded ? <Check className="w-3.5 h-3.5 text-foreground" strokeWidth={3} /> : <UserPlus className="w-3.5 h-3.5" />}
                {isAdding ? 'Adding…' : isAdded ? 'Added' : 'Add to account'}
            </Button>
        </div>
    )
}
