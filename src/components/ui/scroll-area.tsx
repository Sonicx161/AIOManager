import * as React from "react"
import * as ScrollAreaPrimitive from "@radix-ui/react-scroll-area"

import { cn } from "@/lib/utils"

const ScrollArea = React.forwardRef<
    React.ElementRef<typeof ScrollAreaPrimitive.Root>,
    React.ComponentPropsWithoutRef<typeof ScrollAreaPrimitive.Root>
>(({ className, children, ...props }, ref) => (<ScrollAreaPrimitive.Root
    ref={ref}
    data-theme-part="scroll-area"
    className={cn("relative overflow-hidden", className)}
    {...props}
>
    <ScrollAreaPrimitive.Viewport data-theme-part="scroll-viewport" className="h-full w-full rounded-[inherit]">
        {children}
    </ScrollAreaPrimitive.Viewport>
    <ScrollBar />
    <ScrollAreaPrimitive.Corner />
</ScrollAreaPrimitive.Root>))
ScrollArea.displayName = ScrollAreaPrimitive.Root.displayName

const ScrollBar = React.forwardRef<
    React.ElementRef<typeof ScrollAreaPrimitive.ScrollAreaScrollbar>,
    React.ComponentPropsWithoutRef<typeof ScrollAreaPrimitive.ScrollAreaScrollbar>
>(({ className, orientation = "vertical", ...props }, ref) => (<ScrollAreaPrimitive.ScrollAreaScrollbar
    ref={ref}
    data-theme-part="scrollbar"
    orientation={orientation}
    className={cn(
        "flex touch-none select-none transition-colors",
        orientation === "vertical" &&
            "h-full w-2.5 border-l border-l-transparent p-[1px]",
        orientation === "horizontal" &&
            "h-2.5 flex-col border-t border-t-transparent p-[1px]",
        className
    )}
    {...props}
>
    <ScrollAreaPrimitive.ScrollAreaThumb data-theme-part="scroll-thumb" className="relative flex-1 rounded-full bg-border" />
</ScrollAreaPrimitive.ScrollAreaScrollbar>))
ScrollBar.displayName = ScrollAreaPrimitive.ScrollAreaScrollbar.displayName

export { ScrollArea }
