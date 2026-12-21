import { Check } from 'lucide-react'
import { cn } from '@/lib/utils'

interface StepIndicator<S extends string> {
  step: S
  label: string
}

export function StepIndicators<S extends string>({ steps, step }: { steps: readonly StepIndicator<S>[]; step: S }) {
  const stepIndex = steps.findIndex(s => s.step === step)
  return (
    <div className="flex items-center gap-2 mt-2">
      {steps.map((s, i) => {
        const active = s.step === step
        const done = i < stepIndex
        return (
          <div key={s.step} className="flex items-center gap-2 flex-1">
            <div
              className={cn(
                'flex items-center justify-center h-7 w-7 rounded-full text-xs font-bold shrink-0 transition-colors',
                active ? 'bg-primary text-primary-foreground' :
                done ? 'bg-success/20 text-success' :
                'bg-muted text-muted-foreground'
              )}
            >
              {done ? <Check className="h-3.5 w-3.5" /> : i + 1}
            </div>
            <span className={cn(
              'text-xs font-medium truncate',
              active ? 'text-foreground' : 'text-muted-foreground'
            )}>
              {s.label}
            </span>
            {i < steps.length - 1 && (
              <div className={cn(
                'flex-1 h-px',
                done ? 'bg-success/40' : 'bg-border'
              )} />
            )}
          </div>
        )
      })}
    </div>
  )
}
