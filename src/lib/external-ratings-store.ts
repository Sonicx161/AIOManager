import { useSyncExternalStore } from 'react'
import type { ExternalRating } from '@/lib/taste-profile'

const STORAGE_KEY = 'aiom_external_ratings'
const VERSION_KEY = 'aiom_external_ratings_v1'

let cache: ExternalRating[] = []
const listeners = new Set<() => void>()

function loadFromStorage() {
    try {
        const raw = localStorage.getItem(VERSION_KEY)
        if (raw !== '1') return
        const data = localStorage.getItem(STORAGE_KEY)
        if (!data) return
        const parsed = JSON.parse(data)
        if (Array.isArray(parsed)) cache = parsed
    } catch {
    }
}

loadFromStorage()



export function getExternalRatings(): ExternalRating[] {
    return cache
}

export function subscribe(callback: () => void) {
    listeners.add(callback)
    return () => listeners.delete(callback)
}

export function useExternalRatings(): ExternalRating[] {
    return useSyncExternalStore(subscribe, getExternalRatings, getExternalRatings)
}
