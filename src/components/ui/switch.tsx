import * as React from 'react'
import { m } from 'framer-motion'
import { cn } from '@/lib/utils'

interface SwitchProps extends Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  'onChange'
> {
  checked?: boolean
  onCheckedChange?: (checked: boolean) => void
}

const Switch = React.forwardRef<HTMLButtonElement, SwitchProps>(
  ({ className, checked = false, onCheckedChange, disabled, ...props }, ref) => {
    const [isPressed, setIsPressed] = React.useState(false)

    const handleClick = () => {
      if (!disabled && onCheckedChange) {
        onCheckedChange(!checked)
      }
    }

    return (
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        data-state={checked ? 'checked' : 'unchecked'}
        data-theme-part="switch"
        disabled={disabled}
        className={cn(
          'hit-area peer inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-50',
          checked ? 'bg-primary' : 'surface-well',
          className
        )}
        onClick={handleClick}
        onPointerDown={() => setIsPressed(true)}
        onPointerUp={() => setIsPressed(false)}
        onPointerLeave={() => setIsPressed(false)}
        ref={ref}
        {...props}
      >
        <m.span
          data-theme-part="switch-thumb"
          className={cn('pointer-events-none block h-5 rounded-full shadow-lg ring-0', checked ? 'bg-background' : 'bg-foreground/70')}
          animate={{
            x: checked ? 20 : 0,
            width: isPressed ? 24 : 20,
          }}
          transition={{
            type: 'spring',
            stiffness: 500,
            damping: 30,
          }}
        />
      </button>
    )
  }
)
Switch.displayName = 'Switch'

export { Switch }
