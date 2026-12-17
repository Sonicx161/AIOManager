import { useState } from 'react'
import { AccountAvatar } from '@/components/accounts/AccountAvatar'
import { cn } from '@/lib/utils'
import { useUIStore } from '@/store/uiStore'
import type { Account } from '@/types/account'

interface Props {
    name: string
    src?: string
    account?: Pick<Account, 'name' | 'avatar' | 'emoji' | 'email'>
    className?: string
}

export function JellyfinProfilePicture({ name, src, account, className }: Props) {
    const privateNames = useUIStore(s => s.isPrivacyModeEnabled && s.privacyLevelNames > 0)
    const [failed, setFailed] = useState<string>()
    const classes = cn('h-6 w-6 shrink-0 rounded-full', className)
    if (src && src !== failed && !privateNames) {
        return <img src={src} alt="" referrerPolicy="no-referrer" loading="lazy" className={cn(classes, 'object-cover')} onError={() => setFailed(src)} />
    }
    return <AccountAvatar account={privateNames || !account ? { name } : account} size="xs" className={classes} showStatus={false} pulse={false} />
}
