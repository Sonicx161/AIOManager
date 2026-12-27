import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { TagInput } from '@/components/ui/tag-input'
import { Textarea } from '@/components/ui/textarea'
import { Loader2 } from 'lucide-react'

interface AddSavedAddonDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  addUrl: string
  setAddUrl: (value: string) => void
  addName: string
  setAddName: (value: string) => void
  addTags: string[]
  setAddTags: (value: string[]) => void
  allTags: string[]
  addError: string | null
  adding: boolean
  duplicateNotices?: string[]
  onAdd: () => void
}

export function AddSavedAddonDialog({
  open,
  onOpenChange,
  addUrl,
  setAddUrl,
  addName,
  setAddName,
  addTags,
  setAddTags,
  allTags,
  addError,
  adding,
  duplicateNotices = [],
  onAdd,
}: AddSavedAddonDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92dvh] flex-col overflow-hidden sm:max-h-[95vh]">
        <DialogHeader className="shrink-0">
          <DialogTitle>Add Addon by URL</DialogTitle>
          <DialogDescription>
            Enter an addon URL to add it to your library. It will be added to the currently selected profile.
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto py-4">
          <div className="space-y-2">
            <Label htmlFor="addon-url">Addon URL(s) *</Label>
            <Textarea
              id="addon-url"
              value={addUrl}
              onChange={(e) => setAddUrl(e.target.value)}
              placeholder="Paste one or more manifest URLs (one per line)"
              className="min-h-[120px] surface-well border-border"
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="addon-name">Name (optional)</Label>
            <Input
              id="addon-name"
              value={addName}
              onChange={(e) => setAddName(e.target.value)}
              placeholder="Leave blank to use addon's name"
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="addon-tags">Tags</Label>
            <TagInput
              value={addTags}
              onChange={setAddTags}
              placeholder="Add tags... (e.g. Movies, Series)"
              suggestions={allTags}
            />
          </div>

          {duplicateNotices.length > 0 && (
            <div data-theme-part="panel" className="surface-well space-y-1 rounded-xl px-3 py-2.5 text-xs text-muted-foreground">
              {duplicateNotices.map((notice) => (
                <p key={notice}>{notice}. You can add it again if that is intentional.</p>
              ))}
            </div>
          )}

          {addError && (
            <p className="text-sm text-destructive">{addError}</p>
          )}
        </div>

        <DialogFooter className="shrink-0">
          <Button variant="subtle" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={onAdd} disabled={adding}>
            {adding && <Loader2 className="h-4 w-4 animate-spin" />}
            Add Addon
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
