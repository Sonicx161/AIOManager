import { useEffect, useState } from 'react'
import { Layout } from '@/components/layout/Layout'
import { Toaster } from '@/components/ui/toaster'
import { DeployDecisionHost } from '@/components/saved-addons/DeployDecisionSheet'
import { AppRoutes } from '@/routes'
import { useUIStore } from '@/store/uiStore'
import { DeviceNameDialog } from '@/components/auth/DeviceNameDialog'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ErrorBoundary } from '@/components/common/ErrorBoundary'
import { Suspense } from 'react'

import { lazyChunk } from '@/lib/lazy-chunk'

// Always-mounted modals are dead weight in the entry chunk: lazy + latch them so the code loads
// on first open (off the critical path) and stays mounted afterward to keep open/close animations.
const AccountForm = lazyChunk(() => import('@/components/accounts/AccountForm').then(m => ({ default: m.AccountForm })))
const AddonInstaller = lazyChunk(() => import('@/components/addons/AddonInstaller').then(m => ({ default: m.AddonInstaller })))
const KeybindingsHelp = lazyChunk(() => import('@/components/KeybindingsHelp').then(m => ({ default: m.KeybindingsHelp })))
const WhatsNewModal = lazyChunk(() => import('@/components/WhatsNewModal').then(m => ({ default: m.WhatsNewModal })))
const RegisterSuccessDialog = lazyChunk(() => import('@/components/login/RegisterSuccessDialog').then(m => ({ default: m.RegisterSuccessDialog })))

interface AuthenticatedShellProps {
    shortcutsOpen: boolean
    onShortcutsClose: () => void
}

// The authenticated app shell (header, palette host, toasts, always-mounted
// dialogs) lives in its own chunk so the boot closure only carries the login
// path; it is preloaded during boot init once a session exists.
export default function AuthenticatedShell({ shortcutsOpen, onShortcutsClose }: AuthenticatedShellProps) {
    const [deferredModalsMounted, setDeferredModalsMounted] = useState(false)
    useEffect(() => { const t = setTimeout(() => setDeferredModalsMounted(true), 150); return () => clearTimeout(t) }, [])
    const isAddAccountDialogOpen = useUIStore((state) => state.isAddAccountDialogOpen)
    const isAddAddonDialogOpen = useUIStore((state) => state.isAddAddonDialogOpen)
    // Latch: flip true on first open and stay true (keeps the modal mounted for close animations).
    const [accountFormSeen, setAccountFormSeen] = useState(false)
    const [addonInstallerSeen, setAddonInstallerSeen] = useState(false)
    const [keybindingsSeen, setKeybindingsSeen] = useState(false)

    // A brand-new registration flips the authed tree inside register(), which
    // unmounts the login page and its success dialog. Host that dialog here,
    // keyed by the reminder flag register() leaves behind, until it is dismissed.
    const [registeredId, setRegisteredId] = useState('')
    const [regCopied, setRegCopied] = useState(false)
    useEffect(() => {
        try {
            const flag = localStorage.getItem('aiom_show_sync_id_reminder')
            if (flag && flag !== 'true') { setRegisteredId(flag); setRegCopied(false) }
        } catch { /* the banner fallback still offers the UUID */ }
    }, [])
    const dismissRegistration = () => {
        setRegisteredId('')
        try { localStorage.removeItem('aiom_show_sync_id_reminder') } catch { /* best-effort */ }
        window.dispatchEvent(new Event('aiom:reg-success-dismissed'))
    }

    useEffect(() => { if (isAddAccountDialogOpen) setAccountFormSeen(true) }, [isAddAccountDialogOpen])
    useEffect(() => { if (isAddAddonDialogOpen) setAddonInstallerSeen(true) }, [isAddAddonDialogOpen])
    useEffect(() => { if (shortcutsOpen) setKeybindingsSeen(true) }, [shortcutsOpen])

    return (
        <TooltipProvider delayDuration={700} skipDelayDuration={0}>
            <a href="#main-content" className="sr-only focus:not-sr-only focus:absolute focus:top-0 focus:left-0 focus:z-50 focus:p-4 focus:bg-background focus:text-foreground">Skip to main content</a>
            <Layout>
                <AppRoutes />

                {accountFormSeen && <ErrorBoundary compact><Suspense fallback={null}><AccountForm /></Suspense></ErrorBoundary>}
                {addonInstallerSeen && <ErrorBoundary compact><Suspense fallback={null}><AddonInstaller /></Suspense></ErrorBoundary>}

                {registeredId && (
                    <ErrorBoundary compact>
                        <Suspense fallback={null}>
                            <RegisterSuccessDialog
                                registeredId={registeredId}
                                hasCopied={regCopied}
                                onCopied={() => setRegCopied(true)}
                                onEnter={dismissRegistration}
                                onClose={dismissRegistration}
                            />
                        </Suspense>
                    </ErrorBoundary>
                )}
                {deferredModalsMounted && <ErrorBoundary compact><Suspense fallback={null}><WhatsNewModal /></Suspense></ErrorBoundary>}
                {keybindingsSeen && <ErrorBoundary compact><Suspense fallback={null}><KeybindingsHelp isOpen={shortcutsOpen} onClose={onShortcutsClose} /></Suspense></ErrorBoundary>}
            </Layout>
            <Toaster />
            <ErrorBoundary compact><DeployDecisionHost /></ErrorBoundary>
            <ErrorBoundary compact><DeviceNameDialog /></ErrorBoundary>
        </TooltipProvider>
    )
}
