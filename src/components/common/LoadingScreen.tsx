import { useTheme } from '@/contexts/ThemeContext'
import { BrandLogo } from './BrandLogo'
import { cn } from '@/lib/cn'

interface AppLoaderProps {
  variant?: 'boot' | 'route' | 'inline'
  label?: string
  /** Accepted for caller compatibility; boot progress is truthful and indeterminate. */
  steps?: string[]
  className?: string
}

export function AppLoader({
  variant = 'route',
  label = 'Loading workspace',
  className,
}: AppLoaderProps) {
  const { logoUrl } = useTheme()

  if (variant === 'inline') {
    return (
      <div className={cn('inline-flex items-center gap-2 text-xs text-muted-foreground', className)} role="status">
        <span className="relative flex h-2 w-2" aria-hidden="true">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary/50" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-primary" />
        </span>
        <span>{label}</span>
      </div>
    )
  }

  if (variant === 'route') {
    return (
      <div className={cn('w-full min-h-[280px] sm:min-h-[360px] py-12 flex items-center justify-center', className)} role="status">
        <section data-theme-part="panel"
          className="w-full max-w-md rounded-xl border border-border/60 bg-card p-6 shadow-sm text-center"
          aria-label="Loading status"
          aria-live="polite"
        >
          <div className="flex flex-col items-center gap-3">
            <BrandLogo logoUrl={logoUrl} className="h-11 w-11 text-foreground" />
            <p className="text-lg font-bold tracking-tight">AIOManager</p>
            <p className="text-sm text-muted-foreground">{label}</p>
            <div
              role="progressbar"
              aria-label={label}
              data-theme-part="progress"
              className="relative h-1 w-full max-w-[180px] mx-auto overflow-hidden rounded-full bg-secondary"
            >
              <div
                data-theme-part="progress-indicator"
                className="boot-progress-indicator motion-reduce:animate-none absolute inset-y-0 left-0 w-1/3 rounded-full bg-primary"
              />
            </div>
          </div>
        </section>
      </div>
    )
  }

  return (
    <div data-theme-part="app-shell" className={cn('min-h-screen bg-background flex items-center justify-center p-6', className)}>
      <section data-theme-part="panel"
        className="w-full max-w-md rounded-xl border border-border/60 bg-card p-6 shadow-sm text-center"
        aria-label="Application startup status"
        role="status"
        aria-live="polite"
      >
        <div className="flex flex-col items-center gap-3">
          <BrandLogo logoUrl={logoUrl} className="h-11 w-11 text-foreground" />
          <p className="text-lg font-bold tracking-tight">AIOManager</p>
          <p className="text-sm text-muted-foreground">{label}</p>
          {/* Pure CSS rail: AppLoader boots before LazyMotion mounts, so a
              Framer Motion bar would sit blank on cold load. */}
          <div
            role="progressbar"
            aria-label={label}
            data-theme-part="progress"
            className="relative h-1 w-full max-w-[180px] mx-auto overflow-hidden rounded-full bg-secondary"
          >
            <div
              data-theme-part="progress-indicator"
              className="boot-progress-indicator motion-reduce:animate-none absolute inset-y-0 left-0 w-1/3 rounded-full bg-primary"
            />
          </div>
        </div>
      </section>
    </div>
  )
}

export function LoadingScreen() {
  return <AppLoader variant="boot" />
}
