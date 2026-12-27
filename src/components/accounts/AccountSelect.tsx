import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { AccountAvatar } from '@/components/accounts/AccountAvatar'
import { maskAccountLabel } from '@/lib/utils'
import { useUIStore } from '@/store/uiStore'
import type { Account } from '@/types/account'

interface AccountSelectProps {
    id?: string
    accounts: Account[]
    value: string
    onValueChange: (value: string) => void
    placeholder?: string
    disabled?: boolean
    /** Accessible name for the trigger; the visible <label htmlFor={id}> still applies when rendered. */
    ariaLabel?: string
    /** Full display/typeahead text for an account. Defaults to the privacy-masked account label. */
    getLabel?: (account: Account) => string
    /** Short trailing status (e.g. "Added") shown inside each option; excluded from typeahead text. */
    getBadge?: (account: Account) => string | undefined
}

/**
 * Radix account picker shared by household linking and addon install flows.
 * Selection only reports the chosen account; callers keep any consequential
 * action (connect, install) behind their own explicit button.
 */
export function AccountSelect({
    id,
    accounts,
    value,
    onValueChange,
    placeholder = 'Choose an account',
    disabled,
    ariaLabel,
    getLabel,
    getBadge,
}: AccountSelectProps) {
    const privacy = useUIStore(state => state.isPrivacyModeEnabled)
    const nameLevel = useUIStore(state => state.privacyLevelNames)
    const emailLevel = useUIStore(state => state.privacyLevelEmail)
    const labelFor = (account: Account) => {
        if (getLabel) return getLabel(account)
        const raw = account.name?.trim() || account.email || ''
        return raw ? maskAccountLabel({ name: raw, email: account.email }, privacy ? nameLevel : 0, privacy ? emailLevel : 0) : 'Unnamed account'
    }
    const choice = (account: Account) => {
        const badge = getBadge?.(account)
        return (
            <span className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
                <AccountAvatar account={account} size="sm" showStatus={false} pulse={false} />
                <span className="min-w-0 flex-1 whitespace-normal text-sm font-semibold leading-snug [overflow-wrap:anywhere]">{labelFor(account)}</span>
                {badge && <span className="account-select-badge shrink-0 text-xs font-medium text-foreground/80">{badge}</span>}
            </span>
        )
    }
    return (
        <Select disabled={disabled} value={value} onValueChange={onValueChange}>
            <SelectTrigger
                id={id}
                aria-label={ariaLabel}
                className="h-auto min-h-11 gap-3 py-2.5 [&>span]:min-w-0 [&>span]:flex-1 [&>span]:text-left [&>span]:line-clamp-none [&_.account-select-badge]:hidden"
            >
                <SelectValue placeholder={placeholder} />
            </SelectTrigger>
            <SelectContent collisionPadding={16} className="max-h-[var(--radix-select-content-available-height)] w-[var(--radix-select-trigger-width)] max-w-[calc(100vw-2rem)]">
                {accounts.map(account => (
                    <SelectItem
                        key={account.id}
                        value={account.id}
                        textValue={labelFor(account)}
                        className="min-h-11 py-2.5 [&>span:last-child]:block [&>span:last-child]:min-w-0 [&>span:last-child]:w-full"
                    >
                        {choice(account)}
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    )
}
