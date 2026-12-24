// Lazy client-app marks for the Play menu and Now Playing badges: real
// bundled official logos, lazy-loaded, zero cold-boot cost.
import { useEffect, useState } from 'react'
import { Gamepad2, Globe, Monitor, Smartphone, Tablet, Tv } from 'lucide-react'
import { cn } from '@/lib/utils'
import jellyfinLogo from '@/assets/platforms/jellyfin.svg'
import { identifyClient, type DeviceKind } from '@/lib/jellyfin/client-identity'

const CLIENT_LOGOS: Record<string, string> = {
    odin: '/client-logos/odin.webp',
    moonfin: '/client-logos/moonfin.webp',
    swiftfin: '/client-logos/swiftfin.webp',
    infuse: '/client-logos/infuse.webp',
    wholphin: '/client-logos/wholphin.webp',
    streamyfin: '/client-logos/streamyfin.webp',
    findroid: '/client-logos/findroid.webp',
    fladder: '/client-logos/fladder.webp',
    kodi: '/client-logos/kodi.webp',
    aiostreams: '/vault-logos/aiostreams.webp',
    aiometadata: '/vault-logos/aiometadata.webp',
}

function clientLogo(key: string): string | undefined {
    if (key.startsWith('jellyfin-')) return jellyfinLogo
    return CLIENT_LOGOS[key]
}

function KindIcon({ kind, className }: { kind: DeviceKind; className?: string }) {
    const Icon = kind === 'tv' ? Tv
        : kind === 'phone' ? Smartphone
            : kind === 'tablet' ? Tablet
                : kind === 'browser' ? Globe
                    : kind === 'console' ? Gamepad2
                        : Monitor
    return <Icon className={className} />
}

export interface DeviceGlyphProps {
    device: { client?: string; deviceName?: string }
    className?: string
    /** The tiny device-kind corner badge; on by default. */
    badge?: boolean
}

/** Real app logo plus device-kind badge; falls back to the kind icon for unknown clients. */
export function DeviceGlyph({ device, className, badge = true }: DeviceGlyphProps) {
    const identity = identifyClient(device)
    const logo = clientLogo(identity.key)
    const [broken, setBroken] = useState(false)
    useEffect(() => { setBroken(false) }, [logo])
    const showLogo = !!logo && !broken
    return (
        <span className={cn('relative inline-flex h-4 w-4 shrink-0 items-center justify-center', className)}>
            {showLogo
                ? <img src={logo} alt="" loading="lazy" decoding="async" draggable={false} className="h-4 w-4 rounded-[4px] object-contain" onError={() => setBroken(true)} />
                : <KindIcon kind={identity.kind} className="h-4 w-4" />}
            {badge && showLogo && (
                <span className="absolute -bottom-1 -right-1 flex h-2.5 w-2.5 items-center justify-center rounded-full bg-popover text-foreground">
                    <KindIcon kind={identity.kind} className="h-2 w-2" />
                </span>
            )}
        </span>
    )
}
