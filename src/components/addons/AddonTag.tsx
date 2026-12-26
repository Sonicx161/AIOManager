import type { CSSProperties } from "react"
import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"
import { getTagColor } from "@/lib/tag-utils"

interface AddonTagProps {
    tag: string
    className?: string
    isCompact?: boolean
}

export function AddonTag({ tag, className, isCompact = false }: AddonTagProps) {
    const color = getTagColor(tag)
    const style = { '--rx-fill': color.fill, color: color.text } as CSSProperties

    return (
        <Badge
            variant="secondary"
            className={cn(
                "surface-pill pointer-events-none font-medium",
                isCompact ? "mb-0.5 px-2 py-0 leading-5" : "px-2 py-0.5",
                className
            )}
            style={style}
        >
            {tag}
        </Badge>
    )
}
