import { useState, useEffect } from 'react'
import { Rocket } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import { useSyncStore } from '@/store/syncStore'

export function SyncIdReminder() {
    const auth = useSyncStore(s => s.auth)
    const [show, setShow] = useState(false)

    useEffect(() => {
        let flag: string | null = null
        try { flag = localStorage.getItem('aiom_show_sync_id_reminder') } catch {}
        setShow((flag === 'true' || flag === auth.id) && auth.isAuthenticated && !!auth.id)
    }, [auth.isAuthenticated, auth.id])

    useEffect(() => {
        const hide = () => setShow(false)
        window.addEventListener('aiom:reg-success-dismissed', hide)
        return () => window.removeEventListener('aiom:reg-success-dismissed', hide)
    }, [])

    const handleDismiss = () => {
        setShow(false)
        try { localStorage.removeItem('aiom_show_sync_id_reminder') } catch {}
    }



    return (
        <div
            aria-hidden={!show}
            inert={!show}
            className={`grid transition-all duration-300 ease-out motion-reduce:transition-none ${show ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'}`}
        >
            <div className="overflow-hidden">
                <div data-theme-part="panel" className="bg-primary/12 border-b border-primary/25 overflow-hidden relative">
                    <div className="max-w-[1800px] mx-auto w-full px-4 py-3 flex flex-col md:flex-row items-center justify-between gap-4">
                        <div className="flex items-center gap-3">
                            <div data-theme-part="badge" className="h-10 w-10 rounded-full bg-primary/20 flex items-center justify-center shrink-0">
                                <Rocket className="h-5 w-5 text-primary" />
                            </div>
                            <div className="space-y-0.5">
                                <p className="text-sm font-semibold flex items-center gap-2">
                                    Account Successfully Created!
                                </p>
                                <p className="text-xs text-muted-foreground leading-tight max-w-md">
                                    This is your <strong>Account UUID</strong>. Save it somewhere safe like a password manager, e.g. Bitwarden.
                                    It is the <strong>only way</strong> to access your data later as we do not have a password reset system.
                                </p>
                            </div>
                        </div>

                        <div className="flex items-center gap-2 w-full md:w-auto">
                            <div data-theme-part="field" className="flex-1 md:flex-none min-w-0 flex items-center gap-2 bg-background/50 border rounded-lg px-3 py-1.5 font-mono text-xs select-all">
                                <span className="min-w-0 truncate max-w-[150px] md:max-w-[200px]">{auth.id}</span>
                                <CopyButton
                                    value={auth.id || ''}
                                    className="phone-target phone-target-square h-7 w-7 flex items-center justify-center shrink-0"
                                    iconSize={12}
                                />
                            </div>

                            <Button size="sm" onClick={handleDismiss} className="phone-target shrink-0">
                                I've Saved It
                            </Button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    )
}
