// Eager header chrome: the vault-key badge needs these rows, so the menu UI
// itself stays in a lazy chunk while this hook remains in the shell.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useVaultStore } from '@/store/vaultStore'
import { useProviderStore } from '@/store/providerStore'
import { resolveVaultGroup } from '@/lib/constants'
import { registryForKey } from '@/lib/provider-registry-boot'
import {
  buildHeaderRows,
  classifyKey,
  createHealthRequester,
  needsPinMigration,
  parseLegacyPins,
  resolveHeaderPins,
  resolveHeaderVisibility,
  toggleHeaderPin,
  type HeaderKeyInput,
  type HeaderKeyRow,
  type HeaderKeyStatus,
  type VaultHeaderSettings,
} from '@/lib/vault-header-keys'
import { readVaultHeaderSettings, writeVaultHeaderSettings, SYNCED_SETTINGS_EVENT } from '@/lib/synced-settings'
import { triggerSync } from '@/lib/sync-trigger'
import { getActiveWorkspaceId, subscribeWorkspaceChanges } from '@/lib/workspace-persistence'
import type { VaultKey } from '@/types/vault'

type Keyed = HeaderKeyInput & VaultKey
export type Row = HeaderKeyRow<Keyed>

export interface HeaderEntry {
  key: Keyed
  status: HeaderKeyStatus
  selected: boolean
  forced: boolean
}

const requestHealthOnce = createHealthRequester({
  hydrate: () => useProviderStore.getState().hydrateFromCache(),
  needsCheck: () => {
    const { lastRefreshed, isRefreshing } = useProviderStore.getState()
    return !lastRefreshed && !isRefreshing
  },
  refresh: () => useProviderStore.getState().refreshAll(),
})

function withCategory(k: VaultKey): Keyed {
  const registry = registryForKey(k)
  const resolved = k.group ? resolveVaultGroup(k.provider, k.group) : 'Custom'
  return {
    ...k,
    provider: k.provider === 'other' ? registry.vaultProvider : k.provider,
    group: resolved === 'Custom' ? registry.group : resolved,
  }
}

const legacyPinsKey = () => `aiom:vault-pins:${getActiveWorkspaceId() || 'local'}`

function readLegacyPins(): string[] {
  try {
    return parseLegacyPins(localStorage.getItem(legacyPinsKey()))
  } catch {
    return []
  }
}

function useLegacyPins() {
  const [legacy, setLegacy] = useState<string[]>(readLegacyPins)
  useEffect(() => subscribeWorkspaceChanges(() => setLegacy(readLegacyPins())), [])
  return legacy
}

function useVaultHeaderSettings() {
  const [settings, setSettings] = useState<VaultHeaderSettings>(readVaultHeaderSettings)
  useEffect(() => {
    const handle = (event: Event) => {
      if ((event as CustomEvent<{ vaultHeader?: unknown }>).detail?.vaultHeader) setSettings(readVaultHeaderSettings())
    }
    window.addEventListener(SYNCED_SETTINGS_EVENT, handle)
    return () => window.removeEventListener(SYNCED_SETTINGS_EVENT, handle)
  }, [])
  const update = useCallback((change: (current: VaultHeaderSettings) => VaultHeaderSettings) => {
    setSettings(writeVaultHeaderSettings(change(readVaultHeaderSettings())))
    triggerSync()
  }, [])
  return { settings, update }
}

export function useHeaderVaultRows(): {
  rows: Row[]
  attention: number
  toggle: (id: string) => void
  entries: HeaderEntry[]
  settings: VaultHeaderSettings
  updateSettings: (change: (current: VaultHeaderSettings) => VaultHeaderSettings) => void
} {
  const keys = useVaultStore(s => s.keys)
  const health = useProviderStore(s => s.health)
  const legacyPins = useLegacyPins()
  const { settings, update } = useVaultHeaderSettings()
  const pins = useMemo(() => resolveHeaderPins(settings, legacyPins), [settings, legacyPins])
  const toggle = useCallback((id: string) => update(cur => toggleHeaderPin(cur, readLegacyPins(), id)), [update])
  useEffect(() => {
    const current = readVaultHeaderSettings()
    if (!needsPinMigration(current, legacyPins)) return
    writeVaultHeaderSettings({ ...current, pins: legacyPins })
    triggerSync()
  }, [settings, legacyPins])
  useEffect(() => {
    if (keys.length > 0) void requestHealthOnce()
  }, [keys.length])
  return useMemo(() => {
    const input = keys.map(withCategory)
    const pinned = new Set(pins)
    const now = Date.now()
    const rows = buildHeaderRows(input, health, pinned, now, settings)
    const entries = input.map((key): HeaderEntry => {
      const h = health[key.id]
      const { status } = classifyKey(key, h, now)
      const { selected, forced } = resolveHeaderVisibility(key, h, pinned.has(key.id), settings, status === 'expired' || status === 'expiring' || status === 'invalid')
      return { key, status, selected, forced }
    })
    return { rows, attention: rows.filter(r => r.attention).length, toggle, entries, settings, updateSettings: update }
  }, [keys, health, pins, toggle, settings, update])
}
