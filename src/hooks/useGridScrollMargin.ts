import { useLayoutEffect, type Dispatch, type RefObject, type SetStateAction } from 'react'

/** Keeps a virtualized grid's scroll margin in step with layout shifts above it. */
export function useGridScrollMargin(
    gridRef: RefObject<HTMLElement | null>,
    setScrollMargin: Dispatch<SetStateAction<number>>,
): void {
    useLayoutEffect(() => {
        const grid = gridRef.current
        if (!grid) return
        let raf = 0
        const measureOffset = () => {
            cancelAnimationFrame(raf)
            raf = requestAnimationFrame(() => {
                const element = gridRef.current
                if (!element) return
                const next = element.getBoundingClientRect().top + window.scrollY
                setScrollMargin(current => Math.abs(current - next) < 1 ? current : next)
            })
        }
        measureOffset()
        window.addEventListener('resize', measureOffset)
        const observer = new ResizeObserver(measureOffset)
        observer.observe(document.documentElement)
        if (grid.parentElement) observer.observe(grid.parentElement)
        return () => {
            window.removeEventListener('resize', measureOffset)
            observer.disconnect()
            cancelAnimationFrame(raf)
        }
    }, [gridRef, setScrollMargin])
}
