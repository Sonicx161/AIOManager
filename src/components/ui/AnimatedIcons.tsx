import { useEffect, useState } from 'react'
import { m } from 'framer-motion'
import { FileDown, LoaderCircle, RefreshCw, Trash2, ShieldCheck, Settings, Heart } from 'lucide-react'
import { cn } from '@/lib/utils'

interface AnimatedIconProps {
    className?: string
    isAnimating?: boolean
}

export const AnimatedUpdateIcon = ({ className, isAnimating = false }: AnimatedIconProps) => {
    return (
        <div className={cn("relative flex items-center justify-center", className)}>
            <m.div
                animate={isAnimating ? {
                    y: [0, 3, 0],
                    opacity: [1, 0.5, 1],
                } : {}}
                transition={{
                    duration: 1.2,
                    repeat: Infinity,
                    ease: "easeInOut",
                }}
            >
                <FileDown className="h-full w-full" />
            </m.div>
            {isAnimating && (
                <m.div
                    className="absolute inset-0 border-2 border-primary rounded-full"
                    initial={{ scale: 0.8, opacity: 0.5 }}
                    animate={{ scale: 1.5, opacity: 0 }}
                    transition={{
                        duration: 1,
                        repeat: Infinity,
                        ease: "easeOut",
                    }}
                />
            )}
        </div>
    )
}

// Round loader: turns smoothly, rests between turns, pauses while hidden.
// Idle refresh actions keep the static RefreshCw glyph (see AnimatedRefreshIcon).
export const RoundSpinner = ({ className }: { className?: string }) => {
    const [hidden, setHidden] = useState(false)
    useEffect(() => {
        const update = () => setHidden(document.hidden)
        update()
        document.addEventListener('visibilitychange', update)
        return () => document.removeEventListener('visibilitychange', update)
    }, [])
    return (
        <LoaderCircle
            className={cn('svg-overflow-visible round-spinner motion-reduce:animate-none', className)}
            style={hidden ? { animationPlayState: 'paused' } : undefined}
            aria-hidden="true"
        />
    )
}

interface AnimatedRefreshIconProps {
    className?: string
    isAnimating?: boolean
    isRefreshing?: boolean
}

// Idle shows the RefreshCw glyph; refreshing swaps to the round spinner.
export const AnimatedRefreshIcon = ({ className, isAnimating = false, isRefreshing }: AnimatedRefreshIconProps) => {
    const refreshing = isRefreshing ?? isAnimating
    return refreshing
        ? <RoundSpinner className={className} />
        : <RefreshCw className={cn('svg-overflow-visible', className)} aria-hidden="true" />
}



export const AnimatedTrashIcon = ({ className, isAnimating = false }: AnimatedIconProps) => {
    return (
        <m.div
            whileHover={{
                rotate: [0, -10, 10, -10, 0],
                transition: { duration: 0.4 }
            }}
            animate={isAnimating ? {
                scale: [1, 0.9, 1.1, 0],
                opacity: [1, 1, 1, 0]
            } : {}}
            className={cn("flex items-center justify-center", className)}
        >
            <Trash2 className="h-full w-full" />
        </m.div>
    )
}

export const AnimatedShieldIcon = ({ className, isAnimating = false }: AnimatedIconProps) => {
    return (
        <m.div
            animate={isAnimating ? {
                scale: [1, 1.1, 1],
                opacity: [0.8, 1, 0.8]
            } : {}}
            transition={{
                duration: 2,
                repeat: Infinity,
                ease: "easeInOut",
            }}
            className={cn("flex items-center justify-center", className)}
        >
            <ShieldCheck className="h-full w-full" />
        </m.div>
    )
}

export const AnimatedSettingsIcon = ({ className, isAnimating = false }: AnimatedIconProps) => {
    return (
        <m.div
            whileHover={{ rotate: 90 }}
            animate={{
                rotate: isAnimating ? 360 : 0
            }}
            transition={{ duration: 0.5 }}
            className={cn("flex items-center justify-center", className)}
        >
            <Settings className="h-full w-full" />
        </m.div>
    )
}

export const AnimatedHeartIcon = ({ className, isAnimating = false }: AnimatedIconProps) => {
    return (
        <m.div
            whileHover={{ scale: 1.2 }}
            whileTap={{ scale: 0.8 }}
            animate={isAnimating ? {
                scale: [1, 1.4, 1],
                color: ["currentcolor", "#ef4444", "currentcolor"]
            } : {}}
            className={cn("flex items-center justify-center", className)}
        >
            <Heart className="h-full w-full" />
        </m.div>
    )
}
