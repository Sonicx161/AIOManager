import { LayoutGrid, List } from 'lucide-react'
import { cn } from '@/lib/utils'

export type ViewMode = 'grid' | 'list'

interface ViewModeToggleProps {
  value: ViewMode
  onChange: (mode: ViewMode) => void
  gridLabel?: string
  listLabel?: string
  className?: string
}

// Capsule segmented toggle: sunken well track with a lifted pill thumb.
export function ViewModeToggle({ value, onChange, gridLabel = 'Grid view', listLabel = 'List view', className }: ViewModeToggleProps) {
  const btn = (active: boolean) => cn(
    'inline-flex h-8 w-8 items-center justify-center rounded-full p-0 transition-colors max-md:min-h-11 max-md:min-w-11',
    active ? 'surface-raised text-foreground' : 'text-muted-foreground hover:text-foreground'
  )
  return (
    <div data-theme-part="tabs-list" role="group" aria-label="View mode" className={cn('surface-well inline-flex items-center gap-0.5 rounded-full p-0.5', className)}>
      <button type="button" data-theme-part="tab" data-state={value === 'grid' ? 'active' : 'inactive'} aria-label={gridLabel} aria-pressed={value === 'grid'} className={btn(value === 'grid')} onClick={() => onChange('grid')}>
        <LayoutGrid className="h-3.5 w-3.5" />
      </button>
      <button type="button" data-theme-part="tab" data-state={value === 'list' ? 'active' : 'inactive'} aria-label={listLabel} aria-pressed={value === 'list'} className={btn(value === 'list')} onClick={() => onChange('list')}>
        <List className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}
