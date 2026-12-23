import { Suspense } from 'react'
import type { MouseEvent } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import { Copy, MoreVertical, Pencil, Send } from 'lucide-react'
import { AnimatedSettingsIcon, AnimatedTrashIcon } from '@/components/ui/AnimatedIcons'
import { lazyChunk } from '@/lib/lazy-chunk'
import type { SavedAddon } from '@/types/saved-addon'
import type { Account } from '@/types/account'

const SavedAddonEditDialog = lazyChunk(() => import('./SavedAddonEditDialog').then(m => ({ default: m.SavedAddonEditDialog })))
const SavedAddonDeleteConfirm = lazyChunk(() => import('./SavedAddonEditDialog').then(m => ({ default: m.SavedAddonDeleteConfirm })))

export function SavedAddonManageMenu({
  savedAddon,
  onCopyUrl,
  onConfigure,
  onDeploy,
  onCustomize,
  onDelete,
  triggerClassName,
  showDeploy,
}: {
  savedAddon: SavedAddon
  onCopyUrl: (e: MouseEvent) => void
  onConfigure: (e: MouseEvent) => void
  onDeploy?: () => void
  onCustomize: () => void
  onDelete: () => void
  triggerClassName: string
  showDeploy: boolean
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          onClick={(e) => e.stopPropagation()}
          className={triggerClassName}
          aria-label="More options"
        >
          <MoreVertical className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={4} collisionPadding={8} className="w-56 max-w-[calc(100vw-2rem)]">
        <div className="px-2 py-1.5 text-xs font-medium uppercase text-muted-foreground">Manage Saved Addon</div>
        <DropdownMenuItem onClick={onCopyUrl} className="gap-2">
          <Copy className="h-4 w-4" />
          Copy URL
        </DropdownMenuItem>
        {(savedAddon.manifest.behaviorHints?.configurable || savedAddon.manifest.behaviorHints?.configurationRequired) && (
          <DropdownMenuItem onClick={onConfigure} className="gap-2">
            <AnimatedSettingsIcon className="h-4 w-4" />
            Configure
          </DropdownMenuItem>
        )}
        {showDeploy && (
          <DropdownMenuItem onClick={onDeploy} className="gap-2">
            <Send className="h-4 w-4" />
            Deploy
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={onCustomize} className="gap-2">
          <Pencil className="h-4 w-4" />
          Customize
        </DropdownMenuItem>
        <DropdownMenuItem destructive onClick={onDelete} className="gap-2 text-destructive focus:text-destructive">
          <AnimatedTrashIcon className="h-4 w-4" />
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function SavedAddonDialogs({
  savedAddon,
  deployedAccounts,
  detailsOpen,
  onDetailsOpenChange,
  detailsMounted,
  deleteOpen,
  onDeleteOpenChange,
  deleteMounted,
  onConfirmDelete,
}: {
  savedAddon: SavedAddon
  deployedAccounts: Account[]
  detailsOpen: boolean
  onDetailsOpenChange: (open: boolean) => void
  detailsMounted: boolean
  deleteOpen: boolean
  onDeleteOpenChange: (open: boolean) => void
  deleteMounted: boolean
  onConfirmDelete: () => Promise<void> | void
}) {
  return (
    <>
      {detailsMounted && (
        <Suspense fallback={null}>
          <SavedAddonEditDialog
            savedAddon={savedAddon}
            deployedAccounts={deployedAccounts}
            open={detailsOpen}
            onOpenChange={onDetailsOpenChange}
          />
        </Suspense>
      )}

      {deleteMounted && (
        <Suspense fallback={null}>
          <SavedAddonDeleteConfirm
            savedAddon={savedAddon}
            open={deleteOpen}
            onOpenChange={onDeleteOpenChange}
            onConfirm={onConfirmDelete}
          />
        </Suspense>
      )}
    </>
  )
}
