import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { InstancePickerList } from '@/components/addons/aiostreams/InstancePickerList'
import type { AIOStreamsInstance } from '@/hooks/useAIOStreamsInstances'
import { ServerCog } from 'lucide-react'

interface InstancePickerSectionProps {
    instances: AIOStreamsInstance[]
    selected: ReadonlySet<string>
    toggleInstance: (key: string) => void
    namePrivacy: number
    onSelectAll: () => void
    scrollAreaThemePart?: string
    scrollAreaClassName?: string
}

export function InstancePickerSection({
    instances,
    selected,
    toggleInstance,
    namePrivacy,
    onSelectAll,
    scrollAreaThemePart,
    scrollAreaClassName,
}: InstancePickerSectionProps) {
    if (instances.length === 0) {
        return (
            <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
                <div className="rounded-full bg-muted/50 p-3 text-muted-foreground">
                    <ServerCog className="h-6 w-6" />
                </div>
                <p className="text-sm font-medium">No AIOStreams instances found</p>
                <p className="text-xs text-muted-foreground">
                    Install the AIOStreams addon on an account to use this feature.
                </p>
            </div>
        )
    }

    const selectableCount = instances.filter(instance => instance.hasCredentials).length
    const allSelected = selectableCount > 0 && selected.size === selectableCount
    const lockedCount = instances.length - selectableCount

    return (
        <>
            <div className="flex items-center justify-between px-2">
                <Label className="text-xs font-medium text-muted-foreground">
                    {selected.size} of {selectableCount} instance
                    {selectableCount !== 1 ? 's' : ''} selected
                </Label>
                {selectableCount > 0 && (
                    <Button
                        variant="link"
                        size="sm"
                        onClick={onSelectAll}
                        className="h-auto p-0 text-xs"
                    >
                        {allSelected ? 'Deselect All' : 'Select All'}
                    </Button>
                )}
            </div>

            <InstancePickerList
                instances={instances}
                selected={selected}
                toggleInstance={toggleInstance}
                namePrivacy={namePrivacy}
                scrollAreaThemePart={scrollAreaThemePart}
                scrollAreaClassName={scrollAreaClassName}
            />

            {lockedCount > 0 && (
                <p className="px-2 text-xs text-muted-foreground">
                    {lockedCount} instance{lockedCount !== 1 ? 's' : ''} without stored credentials. Open each instance's addon page in AIOManager and enter its AIOS password to enable.
                </p>
            )}
        </>
    )
}
