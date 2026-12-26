import { getPlatformEntry, PLATFORM_REGISTRY } from '@/lib/platform-registry'
import { cn } from '@/lib/utils'
import { Tooltip } from '@/components/ui/tooltip'

export function PlatformSourceBadge({ source, className, label, mediaSources = [] }: { source?: string; className?: string; label?: string; mediaSources?: string[] }) {
    const entry = source ? getPlatformEntry(source) : undefined
    if (!entry) return null

    // Multi-source cluster: the primary platform plus every other platform that
    // reported this watch, side by side as bare icons (no text) in one pill.
    const entries = [entry]
    for (const value of mediaSources) {
        const match = PLATFORM_REGISTRY.find(platform =>
            platform.id.toLowerCase() === value.trim().toLowerCase()
            || platform.name.toLowerCase() === value.trim().toLowerCase())
        if (match && !entries.some(item => item.id === match.id)) entries.push(match)
    }
    // Legacy folded rows carry product labels rather than platform ids: when a
    // second source is recorded but none resolved, keep the Jellyfin companion.
    const jellyfin = PLATFORM_REGISTRY.find(platform => platform.id === 'jellyfin')
    if (entries.length === 1 && source !== 'jellyfin' && mediaSources.length > 0 && jellyfin) entries.push(jellyfin)

    return (
        <Tooltip content={`From ${[label || entry.name, ...mediaSources].filter((value, i, all) => all.indexOf(value) === i).join(', ')}`}>
            <div
                className={cn(
                    'surface-raised absolute top-2 left-2 z-20 flex h-6 w-fit min-w-6 items-center justify-center gap-0.5 overflow-hidden rounded-full px-1',
                    className
                )}
            >
                {entries.map(item => (
                    <img key={item.id} src={item.logo} alt={label || item.name} className="h-[18px] w-[18px] shrink-0 object-contain" loading="lazy" />
                ))}
            </div>
        </Tooltip>
    )
}
