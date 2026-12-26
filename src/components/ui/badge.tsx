import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

const badgeVariants = cva(
  "inline-flex items-center justify-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap transition-colors [&_svg]:h-3 [&_svg]:w-3 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "surface-lit text-primary-foreground",
        secondary:
          "surface-pill text-secondary-foreground [--rx-fill:hsl(var(--muted)/0.55)]",
        destructive:
          "surface-pill text-destructive [--rx-fill:hsl(var(--destructive)/0.14)]",
        success:
          "surface-pill text-success [--rx-fill:hsl(var(--success)/0.12)]",
        warning:
          "surface-pill text-warning [--rx-fill:hsl(var(--warning)/0.12)]",
        outline: "surface-pill text-foreground",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <div data-theme-part="badge" data-variant={variant ?? 'default'} className={cn(badgeVariants({ variant }), className)} {...props} />
  )
}

export { Badge }
