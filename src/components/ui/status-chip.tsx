import * as React from 'react'
import { cn } from '@/lib/utils'

type StatusChipVariant = 'muted' | 'primary' | 'success' | 'warning' | 'destructive' | 'info'
type StatusChipSize = 'xs' | 'sm' | 'md'

const variantClasses: Record<StatusChipVariant, string> = {
  muted: 'surface-pill [--rx-fill:hsl(var(--muted)/0.4)] text-muted-foreground',
  primary: 'surface-pill [--rx-fill:hsl(var(--primary)/0.12)] text-primary',
  success: 'surface-pill [--rx-fill:hsl(var(--success)/0.1)] text-success',
  warning: 'surface-pill [--rx-fill:hsl(var(--warning)/0.1)] text-warning',
  destructive: 'surface-pill [--rx-fill:hsl(var(--destructive)/0.1)] text-destructive',
  info: 'surface-pill [--rx-fill:hsl(var(--info)/0.12)] text-info',
}

const sizeClasses: Record<StatusChipSize, string> = {
  xs: 'h-5 px-2 text-[10px]',
  sm: 'h-6 px-2 text-xs',
  md: 'h-8 px-3 text-xs',
}

export interface StatusChipProps extends React.HTMLAttributes<HTMLSpanElement> {
  icon?: React.ReactNode
  variant?: StatusChipVariant
  size?: StatusChipSize
}

function StatusChip({
  icon,
  variant = 'muted',
  size = 'sm',
  className,
  children,
  ...props
}: StatusChipProps) {
  return (
    <span
      data-theme-part="badge"
      data-variant={variant}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border font-medium whitespace-nowrap',
        variantClasses[variant],
        sizeClasses[size],
        '[&_svg]:h-3.5 [&_svg]:w-3.5 [&_svg]:shrink-0',
        className
      )}
      {...props}
    >
      {icon}
      {children}
    </span>
  )
}

export { StatusChip }
