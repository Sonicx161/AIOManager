import * as React from "react"
import * as TabsPrimitive from "@radix-ui/react-tabs"

import { cn } from "@/lib/utils"

const Tabs = TabsPrimitive.Root

/** One tab bar system: a pill card that wraps two-up on phone, or scrolls when it is a long rail. */
const TabsList = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.List>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>
>(({ className, ...props }, ref) => {
  // Single-row lists (overflow-x-auto / flex-nowrap) scroll sideways; the rest
  // lay out two-up on phone so labels and count badges never overlap.
  const scrolls = !!className && /(^|\s)(overflow-x-auto|flex-nowrap)(\s|$)/.test(className)
  return (
    <TabsPrimitive.List
      data-theme-part="tabs-list"
      ref={ref}
      className={cn(
        "surface-well inline-flex h-auto w-fit max-w-full flex-wrap items-center justify-start gap-0.5 rounded-[14px] p-[3px] text-muted-foreground",
        "max-sm:w-full max-sm:gap-1",
        scrolls
          ? "max-sm:flex-nowrap max-sm:overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          : "max-sm:grid max-sm:grid-cols-2",
        className
      )}
      {...props}
    />
  )
})
TabsList.displayName = TabsPrimitive.List.displayName

const TabsTrigger = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger> & { animated?: boolean }
>(({ className, children, animated: _animated = true, ...props }, ref) => {
  const activeClass = "data-[state=active]:text-foreground"
  return (
    <TabsPrimitive.Trigger
      data-theme-part="tab"
      ref={ref}
      className={cn(
        "hit-area relative inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-[11px] border border-transparent px-3.5 py-1.5 text-sm font-medium transition-[background-color,box-shadow,color] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-9 max-sm:px-2 max-sm:text-xs max-[359px]:!text-[11px]",
        "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground",
        activeClass,
        className
      )}
      {...props}
    >
      <span className="relative z-10 flex items-center justify-center gap-1.5 max-sm:gap-1">
        {children}
      </span>
    </TabsPrimitive.Trigger>
  )
})
TabsTrigger.displayName = TabsPrimitive.Trigger.displayName

const TabsContent = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content> & { animated?: boolean }
>(({ className, animated = true, ...props }, ref) => (
  <TabsPrimitive.Content
    data-theme-part="tab-panel"
    ref={ref}
    className={cn(
      "mt-2 outline-none",
      animated && "data-[state=active]:animate-in data-[state=active]:fade-in-0 data-[state=active]:duration-150",
      className
    )}
    {...props}
  />
))
TabsContent.displayName = TabsPrimitive.Content.displayName

export { Tabs, TabsList, TabsTrigger, TabsContent }
