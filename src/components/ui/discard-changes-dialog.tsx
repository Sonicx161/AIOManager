import type { ReactNode } from 'react'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './dialog'
import { Button } from './button'

interface DiscardChangesDialogProps {
  open: boolean
  /** Called with false for Keep editing, Escape, backdrop or any other dismissal. */
  onOpenChange: (open: boolean) => void
  /** Called only when the draft should really be thrown away. */
  onDiscard: () => void
  title?: string
  description?: ReactNode
}

/**
 * Small confirm layer for closing a form with an unsaved draft. Built on the
 * shared Dialog so it stacks above the sheet it guards, traps focus, and lets
 * Escape/backdrop mean "Keep editing" (the safe default). The draft itself is
 * never passed in, so nothing sensitive is copied into this layer.
 */
export function DiscardChangesDialog({
  open,
  onOpenChange,
  onDiscard,
  title = 'Discard changes?',
  description = 'Your unsaved changes will be lost.',
}: DiscardChangesDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent hideClose className="flex max-h-[88vh] max-w-sm flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="pr-12 px-6 pb-5 pt-7 text-center">
          <DialogTitle className="text-xl tracking-tight">{title}</DialogTitle>
          <DialogDescription className="text-pretty text-sm leading-6">{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter className="px-4 pb-4 pt-0">
          <Button
            variant="subtle"
            data-autofocus="true"
            onClick={() => onOpenChange(false)}
            ripple={false}
            className="h-11 rounded-full"
          >
            Keep editing
          </Button>
          <Button
            variant="destructive"
            onClick={onDiscard}
            ripple={false}
            className="h-11 rounded-full"
          >
            Discard
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
