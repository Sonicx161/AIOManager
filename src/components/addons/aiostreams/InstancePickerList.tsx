import { Checkbox } from '@/components/ui/checkbox'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Tooltip } from '@/components/ui/tooltip'
import { AddonLogo } from '@/components/discover/AddonLogo'
import { maskNameLevel } from '@/lib/utils'
import type { AIOStreamsInstance } from '@/hooks/useAIOStreamsInstances'
import { Lock } from 'lucide-react'

export function hostOf(baseUrl: string): string {
  try {
    return baseUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '')
  } catch {
    return baseUrl
  }
}

export function instanceKey(inst: Pick<AIOStreamsInstance, 'baseUrl' | 'uuid'>): string {
  return `${inst.baseUrl}|${inst.uuid}`
}

interface InstancePickerListProps {
  instances: AIOStreamsInstance[]
  selected: ReadonlySet<string>
  toggleInstance: (key: string) => void
  namePrivacy: number
  scrollAreaClassName?: string
  scrollAreaThemePart?: string
}

export function InstancePickerList({
  instances,
  selected,
  toggleInstance,
  namePrivacy,
  scrollAreaClassName = 'h-64 rounded-md border p-2',
  scrollAreaThemePart,
}: InstancePickerListProps) {
  return (
    <ScrollArea data-theme-part={scrollAreaThemePart} className={scrollAreaClassName}>
      <div className="space-y-1">
        {instances.map((inst) => {
          const key = instanceKey(inst)
          const locked = !inst.hasCredentials
          const checked = selected.has(key)
          const host = hostOf(inst.baseUrl)
          const isDefault = !inst.addonName || inst.addonName === 'AIOStreams'
          const accountNames = inst.accounts.map(a => maskNameLevel(a.accountName, namePrivacy)).join(', ')
          const primaryLabel = isDefault ? accountNames : inst.addonName
          const secondaryLabel = isDefault ? host : `${accountNames} · ${host}`
          return (
            <Tooltip
              key={key}
              content={locked ? 'No stored credentials for this instance' : undefined}
              disabled={!locked}
            >
              <label
                data-theme-part="menu-item"
                className={`flex items-center gap-3 rounded-md p-2 transition-colors ${
                  locked
                    ? 'cursor-not-allowed opacity-60'
                    : 'cursor-pointer hover:bg-muted/50'
                }`}
              >
                <Checkbox
                  checked={checked}
                  disabled={locked}
                  onCheckedChange={() => toggleInstance(key)}
                />
                <AddonLogo
                  src={inst.logo}
                  name={primaryLabel}
                  className="h-8 w-8"
                  letterClassName="text-xs"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <p className="truncate text-sm font-medium">{primaryLabel}</p>
                    {locked && (
                      <Lock className="h-3 w-3 shrink-0 text-muted-foreground" />
                    )}
                  </div>
                  <p className="truncate text-xs text-muted-foreground">
                    {secondaryLabel}
                  </p>
                </div>
              </label>
            </Tooltip>
          )
        })}
      </div>
    </ScrollArea>
  )
}
