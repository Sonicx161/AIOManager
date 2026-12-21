import { useEffect, type RefObject } from 'react'

/** Closes a popover on a mousedown outside its anchor container and optional dropdown. */
export function useDismissOnOutsideClick(
  open: boolean,
  setOpen: (open: boolean) => void,
  containerRef: RefObject<HTMLElement | null>,
  dropdownRef?: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      const container = containerRef.current
      if (!container || container.contains(e.target as Node)) return
      const dropdown = dropdownRef?.current
      if (dropdown?.contains(e.target as Node)) return
      setOpen(false)
    }
    if (open) document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open, setOpen, containerRef, dropdownRef])
}
