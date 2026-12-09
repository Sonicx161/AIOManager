import { useEffect } from 'react'

// Writes the element's border-box height into a root CSS variable, once and
// then only on real changes. The effect keeps first paint and SSR on the fallback.
export function useMeasuredHeightVar(selector: string, property: string, enabled = true): void {
    useEffect(() => {
        if (!enabled || typeof window === 'undefined') return
        const element = document.querySelector<HTMLElement>(selector)
        if (!element) return
        const root = document.documentElement
        let lastHeight = -1
        const sync = () => {
            const height = Math.ceil(element.getBoundingClientRect().height)
            if (height <= 0 || height === lastHeight) return
            lastHeight = height
            root.style.setProperty(property, `${height}px`)
        }
        sync()
        if (typeof ResizeObserver === 'undefined') return
        const observer = new ResizeObserver(sync)
        observer.observe(element, { box: 'border-box' })
        return () => {
            observer.disconnect()
            root.style.removeProperty(property)
        }
    }, [selector, property, enabled])
}
