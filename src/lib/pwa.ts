interface BeforeInstallPromptEvent extends Event {
    prompt: () => Promise<void>
    userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

let deferredPrompt: BeforeInstallPromptEvent | null = null
const listeners = new Set<(canInstall: boolean) => void>()

function notify() {
    for (const l of listeners) l(!!deferredPrompt)
}

export const SW_UPDATE_THROTTLE_MS = 5 * 60 * 1000

let lastSwUpdateCheck = 0
let swRegistration: ServiceWorkerRegistration | null = null
let swUpdateListenersAttached = false

interface SwUpdatable {
    update: () => Promise<unknown>
}

/** Throttled, failure-swallowed SW update check. Returns true when a check was attempted. */
export function checkSwForUpdate(registration: SwUpdatable | null, now = Date.now(), throttleMs = SW_UPDATE_THROTTLE_MS): boolean {
    if (!registration) return false
    if (now - lastSwUpdateCheck < throttleMs) return false
    lastSwUpdateCheck = now
    try {
        void Promise.resolve(registration.update()).catch(() => { /* non-fatal */ })
    } catch { /* non-fatal */ }
    return true
}

export function registerServiceWorker() {
    if (!import.meta.env.PROD) return
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
    if (!swUpdateListenersAttached) {
        swUpdateListenersAttached = true
        // Long-lived suspended tabs only re-check the SW on navigation by
        // default; re-check (throttled) when the tab becomes visible/focused.
        // No controllerchange reload: stale-chunk recovery owns that path.
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) checkSwForUpdate(swRegistration)
        })
        window.addEventListener('focus', () => { checkSwForUpdate(swRegistration) })
    }
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js')
            .then((registration) => { swRegistration = registration })
            .catch(() => { /* non-fatal */ })
    })
}

export function initInstallPrompt() {
    if (typeof window === 'undefined') return
    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault()
        deferredPrompt = e as BeforeInstallPromptEvent
        notify()
    })
    window.addEventListener('appinstalled', () => {
        deferredPrompt = null
        notify()
    })
}

export function canInstall(): boolean {
    return !!deferredPrompt
}

export function subscribeInstall(listener: (canInstall: boolean) => void): () => void {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
}

export async function promptInstall(): Promise<boolean> {
    if (!deferredPrompt) return false
    await deferredPrompt.prompt()
    const choice = await deferredPrompt.userChoice
    deferredPrompt = null
    notify()
    return choice.outcome === 'accepted'
}
