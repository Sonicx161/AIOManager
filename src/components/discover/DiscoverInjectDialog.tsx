import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { instanceKey } from '@/components/addons/aiostreams/InstancePickerList'
import { InstancePickerSection } from '@/components/addons/aiostreams/InstancePickerSection'
import { useToast } from '@/hooks/use-toast'
import { getStoredAIOStreamsPassword } from '@/lib/aiostreams-utils'
import { useUIStore } from '@/store/uiStore'
import { toggleSetValue } from '@/lib/set-utils'
import type { AIOStreamsInstance, AIOStreamsInstanceAccount } from '@/hooks/useAIOStreamsInstances'
import { Loader2 } from 'lucide-react'

export type DiscoverInjectInstance = AIOStreamsInstance

export interface DiscoverInjectSelection {
  baseUrl: string
  uuid: string
  password: string
  accounts: AIOStreamsInstanceAccount[]
  transportUrl: string
}

interface DiscoverInjectDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  addonName: string
  instances: DiscoverInjectInstance[]
  onConfirm: (selectedInstances: DiscoverInjectSelection[]) => Promise<void>
}

export function DiscoverInjectDialog({
  open,
  onOpenChange,
  addonName,
  instances,
  onConfirm,
}: DiscoverInjectDialogProps) {
  const { toast } = useToast()
  const isPrivacyModeEnabled = useUIStore(s => s.isPrivacyModeEnabled)
  const privacyLevelNames = useUIStore(s => s.privacyLevelNames)
  const namePrivacy = isPrivacyModeEnabled ? privacyLevelNames : 0
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(false)

  const handleOpenChange = (next: boolean) => {
      if (!next && loading) return
      onOpenChange(next)
  }

  const resetState = useCallback(() => {
    setSelected(new Set())
    setLoading(false)
  }, [])

  useEffect(() => {
    if (!open) resetState()
  }, [open, resetState])

  const selectableInstances = useMemo(
    () => instances.filter((i) => i.hasCredentials),
    [instances]
  )

  const toggleInstance = (key: string) => {
    setSelected((prev) => toggleSetValue(prev, key))
  }

  const handleSelectAll = () => {
    if (selectableInstances.length > 0 && selected.size === selectableInstances.length) {
      setSelected(new Set())
    } else {
      setSelected(new Set(selectableInstances.map(instanceKey)))
    }
  }

  const handleConfirm = async () => {
    if (selected.size === 0) return
    setLoading(true)
    try {
      const payload: DiscoverInjectSelection[] = []
      for (const inst of instances) {
        if (!selected.has(instanceKey(inst))) continue
        const password = getStoredAIOStreamsPassword(inst.baseUrl, inst.uuid)
        if (!password) continue
        payload.push({ baseUrl: inst.baseUrl, uuid: inst.uuid, password, accounts: inst.accounts, transportUrl: inst.transportUrl })
      }
      if (payload.length === 0) {
        toast({
          title: 'No instances available',
            description: "No stored credentials. Open each instance's addon page in AIOManager and enter its AIOS password to enable.",
          variant: 'destructive',
        })
        return
      }
      await onConfirm(payload)
      toast({
        title: 'Added to AIOStreams',
        description: `Added ${addonName.trim() || 'the addon'} to ${payload.length} instance${payload.length !== 1 ? 's' : ''}.`,
      })
      onOpenChange(false)
    } catch (error) {
      toast({
        title: 'Could not add the addon',
                description: error instanceof Error ? error.message : 'Something went wrong.',
        variant: 'destructive',
      })
    } finally {
      setLoading(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader className="pr-12">
          <DialogTitle>Add to AIOStreams</DialogTitle>
          <DialogDescription>
            {addonName.trim()
              ? `Add ${addonName.trim()} as a custom addon to your AIOStreams instance(s).`
              : 'Add this addon as a custom addon to your AIOStreams instance(s).'}
          </DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4 py-4">
          <InstancePickerSection
            instances={instances}
            selected={selected}
            toggleInstance={toggleInstance}
            namePrivacy={namePrivacy}
            onSelectAll={handleSelectAll}
            scrollAreaThemePart="panel"
          />
        </div>

        <DialogFooter>
          <Button variant="subtle" onClick={() => onOpenChange(false)} disabled={loading}>
            Cancel
          </Button>
          <Button
            className="gap-2"
            onClick={handleConfirm}
            disabled={loading || selected.size === 0}
          >
            {loading && <Loader2 className="h-4 w-4 animate-spin" />}
            {loading ? 'Adding...' : 'Add to AIOStreams'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
