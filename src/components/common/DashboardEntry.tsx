import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiFetch } from '@/lib/http-client'
import { cn } from '@/lib/utils'

/** A public status check only; admin data and authentication stay on the dashboard. */
export function DashboardEntry({ className }: { className?: string }) {
    const [visible, setVisible] = useState(false)

    // Deliberately not React Query: this renders on the login gate, which must
    // not pull the query provider into the boot chunk.
    useEffect(() => {
        const controller = new AbortController()
        apiFetch<{ enabled?: boolean; rememberedBrowser?: boolean }>('/admin/status', {
            signal: controller.signal, authHeaders: {}, timeoutMs: 5000,
        }).then(result => {
            if (controller.signal.aborted) return
            // Fail closed: only a browser whose known-device cookie verifies sees the entry.
            setVisible(result.ok && result.data?.enabled === true && result.data?.rememberedBrowser === true)
        }).catch(() => {})
        return () => controller.abort()
    }, [])

    if (!visible) return null

    return (
        <Link
            to="/dashboard"
            className={cn(
                'text-xs text-muted-foreground hover:text-primary transition-colors',
                className,
            )}
        >
            Dashboard →
        </Link>
    )
}
