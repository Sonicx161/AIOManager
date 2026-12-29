import * as React from 'react'
import { Copy, Check } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Tooltip } from '@/components/ui/tooltip'
import { copyToClipboard, copyTextToClipboard } from '@/lib/clipboard'

export { copyTextToClipboard }

interface CopyButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  value: string
  onCopied?: () => void
  iconSize?: number
  variant?: 'ghost' | 'outline' | 'inline' | 'subtle'
}

const CopyButton = React.forwardRef<HTMLButtonElement, CopyButtonProps>(
  ({ value, onCopied, iconSize = 14, variant = 'ghost', className, children, onClick, ...props }, ref) => {
    const [copied, setCopied] = React.useState(false)
    const resetTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
    const ariaLabel = props['aria-label'] ?? (copied ? 'Copied to clipboard' : 'Copy to clipboard')

    React.useEffect(() => () => {
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current)
    }, [])

    const handleCopy = async (e: React.MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation()
      onClick?.(e)
      if (e.defaultPrevented) return

      try {
        const ok = await copyToClipboard(value)
        if (ok) {
          // A repeat click restarts the window: clear the prior reset timer
          // so copied holds until 2s after the LAST click (and never stacks).
          if (resetTimerRef.current) clearTimeout(resetTimerRef.current)
          setCopied(true)
          onCopied?.()
          resetTimerRef.current = setTimeout(() => {
            resetTimerRef.current = null
            setCopied(false)
          }, 2000)
        } else if (import.meta.env.DEV) {
          console.error('[CopyButton] Failed to copy to clipboard: no clipboard mechanism succeeded')
        }
      } catch (copyError) {
        if (import.meta.env.DEV) console.error('[CopyButton] Failed to copy to clipboard:', copyError)
      }
    }

    const variantClasses = {
      ghost: 'p-1.5 rounded-xl hover:bg-muted/60 text-muted-foreground hover:text-foreground transition-colors',
      outline: 'p-1.5 rounded-xl border border-border/40 hover:bg-muted/50 text-muted-foreground hover:text-foreground transition-colors',
      inline: 'p-0.5 text-muted-foreground hover:text-foreground transition-colors',
      subtle: 'p-1.5 rounded-xl bg-muted/30 text-muted-foreground hover:bg-muted/50 hover:text-foreground transition-colors border border-border/30',
    }

    return (
      <Tooltip content={copied ? 'Copied!' : 'Copy to clipboard'} side="top">
        <button data-theme-part="button"
          ref={ref}
          type="button"
          className={cn(
            'hit-area relative inline-flex items-center justify-center shrink-0',
            variantClasses[variant],
            className
          )}
          {...props}
          onClick={handleCopy}
          aria-label={ariaLabel}
        >
          <span className="aio-copy-icon" data-copied={copied} aria-hidden="true">
            <span className="aio-copy-copy"><Copy size={iconSize} /></span>
            <span className="aio-copy-check text-success"><Check size={iconSize} /></span>
          </span>
          {children}
        </button>
      </Tooltip>
    )
  }
)
CopyButton.displayName = 'CopyButton'

export { CopyButton }
