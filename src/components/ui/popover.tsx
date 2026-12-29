"use client"

import * as React from "react"
import * as PopoverPrimitive from "@radix-ui/react-popover"
import { cn } from "@/lib/utils"

const Popover = PopoverPrimitive.Root

const PopoverClose = PopoverPrimitive.Close

const PopoverTrigger = React.forwardRef<
    React.ElementRef<typeof PopoverPrimitive.Trigger>,
    React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Trigger>
>((props, ref) => <PopoverPrimitive.Trigger data-theme-part="button" ref={ref} {...props} />)
PopoverTrigger.displayName = PopoverPrimitive.Trigger.displayName

const isOverlaySheetNode = (node: EventTarget | null | undefined): boolean =>
    node instanceof Element && !!node.closest('[data-theme-part="menu-sheet"], [data-sheet-overlay]')

const isInsideOverlaySheet = (event: Event): boolean => {
    if (isOverlaySheetNode(event.target)) return true
    const detail = (event as CustomEvent<{ originalEvent?: Event }>).detail
    return isOverlaySheetNode(detail?.originalEvent?.target)
}

const PopoverContent = React.forwardRef<
    React.ElementRef<typeof PopoverPrimitive.Content>,
    React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(({ className, align = "center", sideOffset = 4, onPointerDownOutside, onFocusOutside, onInteractOutside, onEscapeKeyDown, ...props }, ref) => (<PopoverPrimitive.Portal>
    <PopoverPrimitive.Content
        data-theme-part="popover"
        ref={ref}
        align={align}
        sideOffset={sideOffset}
        onEscapeKeyDown={(event) => {
            onEscapeKeyDown?.(event)
            // A nested mobile action sheet owns the first Escape: closing
            // only the sheet returns to this popover, a second Escape closes it.
            if (!event.defaultPrevented && document.querySelector('[data-theme-part="menu-sheet"][data-state="open"]')) {
                event.preventDefault()
            }
        }}
        onPointerDownOutside={(event) => {
            onPointerDownOutside?.(event)
            if (!event.defaultPrevented && isInsideOverlaySheet(event)) event.preventDefault()
        }}
        onFocusOutside={(event) => {
            onFocusOutside?.(event)
            if (!event.defaultPrevented && isInsideOverlaySheet(event)) event.preventDefault()
        }}
        onInteractOutside={(event) => {
            onInteractOutside?.(event)
            if (!event.defaultPrevented && isInsideOverlaySheet(event)) event.preventDefault()
        }}
        className={cn(
            "surface-dialog z-[80] w-72 rounded-xl p-4 text-card-foreground outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
            // Cider's open spring for popovers: the zoom entrance overshoots slightly.
            "data-[state=open]:duration-[240ms] data-[state=open]:ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:animate-none",
            className
        )}
        {...props}
    />
</PopoverPrimitive.Portal>))
PopoverContent.displayName = PopoverPrimitive.Content.displayName

export { Popover, PopoverClose, PopoverTrigger, PopoverContent }
