import { useEffect, useMemo, useState } from 'react'
import { formatHost } from '@/lib/addon-sync-workspace'

export interface AddonTargetOption {
    transportUrl: string
    baseUrl: string
    uuid: string
    addonName: string
    accountName: string
}

/** Target selection shared by both sync workspaces; the caller supplies the stored-password lookup. */
export function useAddonTargetSelection<T extends AddonTargetOption>({
    targetOptions,
    getStoredPassword,
}: {
    targetOptions: T[]
    getStoredPassword: (baseUrl: string, uuid: string) => string | null
}) {
    const [selectedTargets, setSelectedTargets] = useState<Map<string, string>>(new Map())
    const [showPasswords, setShowPasswords] = useState<Record<string, boolean>>({})
    const [targetQuery, setTargetQuery] = useState('')

    useEffect(() => {
        const valid = new Set(targetOptions.map(target => target.transportUrl))
        setSelectedTargets(prev => {
            const next = new Map(Array.from(prev.entries()).filter(([url]) => valid.has(url)))
            return next.size === prev.size ? prev : next
        })
    }, [targetOptions])

    const filteredTargets = useMemo(() => {
        const query = targetQuery.trim().toLowerCase()
        if (!query) return targetOptions
        return targetOptions.filter(target => [
            target.addonName, target.accountName, target.baseUrl, target.uuid, formatHost(target.baseUrl),
        ].join(' ').toLowerCase().includes(query))
    }, [targetOptions, targetQuery])

    const groupedTargets = useMemo(() => {
        const groups = new Map<string, T[]>()
        filteredTargets.forEach(target => {
            groups.set(target.baseUrl, [...(groups.get(target.baseUrl) ?? []), target])
        })
        return Array.from(groups.entries()).map(([baseUrl, targets]) => ({ baseUrl, targets }))
    }, [filteredTargets])

    const allVisibleSelected = filteredTargets.length > 0
        && filteredTargets.every(target => selectedTargets.has(target.transportUrl))

    const toggleTarget = (target: T) => setSelectedTargets(prev => {
        const next = new Map(prev)
        if (next.has(target.transportUrl)) next.delete(target.transportUrl)
        else next.set(target.transportUrl, getStoredPassword(target.baseUrl, target.uuid) || '')
        return next
    })

    const setTargetPassword = (transportUrl: string, password: string) => setSelectedTargets(prev => {
        const next = new Map(prev)
        next.set(transportUrl, password)
        return next
    })

    const toggleVisibleTargets = () => setSelectedTargets(prev => {
        const next = new Map(prev)
        filteredTargets.forEach(target => {
            if (allVisibleSelected) next.delete(target.transportUrl)
            else next.set(target.transportUrl, getStoredPassword(target.baseUrl, target.uuid) || '')
        })
        return next
    })

    const togglePasswordVisibility = (transportUrl: string) => setShowPasswords(prev => ({
        ...prev, [transportUrl]: !prev[transportUrl],
    }))

    return {
        selectedTargets, setSelectedTargets, showPasswords, togglePasswordVisibility,
        targetQuery, setTargetQuery, filteredTargets, groupedTargets, allVisibleSelected,
        toggleTarget, setTargetPassword, toggleVisibleTargets,
    }
}
