import type { AddonDescriptor } from '@/types/addon'
import { normalizeAddonUrl } from './addon-url.ts'
import { getAddonInstanceKey } from './addon-instance-identity.ts'

export function getAddonUrlKey(url: string): string {
  return normalizeAddonUrl(url)
}

function hasKeys(value: Record<string, unknown> | undefined): boolean {
  return Boolean(value && Object.keys(value).length > 0)
}

function withoutUndefined<T extends object>(value: T | undefined): Partial<T> {
  if (!value) return {}
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>
}

function mergeDuplicateAddon(existing: AddonDescriptor, incoming: AddonDescriptor): AddonDescriptor {
  // Intentional asymmetry: existing flags preserve local controls such as
  // protected/disabled, while incoming metadata can refresh deployment labels.
  const flags = {
    ...(incoming.flags || {}),
    ...(existing.flags || {}),
  }
  const metadata = {
    ...withoutUndefined(existing.metadata),
    ...withoutUndefined(incoming.metadata),
  }

  return {
    ...existing,
    ...incoming,
    transportUrl: incoming.transportUrl || existing.transportUrl,
    manifest: incoming.manifest || existing.manifest,
    flags: hasKeys(flags) ? flags : undefined,
    metadata: hasKeys(metadata) ? metadata : undefined,
    catalogOverrides: incoming.catalogOverrides || existing.catalogOverrides,
    note: incoming.note ?? existing.note,
    syncToLibrary: incoming.syncToLibrary ?? existing.syncToLibrary,
  }
}

// Identical normalized URLs only. Collection writes use this (never the instance
// fold), so copies kept apart on purpose survive every later write.
export function dedupeAddonsByUrl(addons: AddonDescriptor[]): AddonDescriptor[] {
  const result: AddonDescriptor[] = []
  const indexByUrl = new Map<string, number>()

  for (const addon of Array.isArray(addons) ? addons : []) {
    if (!addon || typeof addon !== 'object') continue
    const key = getAddonUrlKey(typeof addon.transportUrl === 'string' ? addon.transportUrl : '')
    if (!key) {
      result.push(addon)
      continue
    }

    const existingIndex = indexByUrl.get(key)
    if (existingIndex === undefined) {
      indexByUrl.set(key, result.length)
      result.push(addon)
      continue
    }

    result[existingIndex] = mergeDuplicateAddon(result[existingIndex], addon)
  }

  return result
}

// Where a URL install lands, decided before any dedupe: the entry at the same URL, else
// the sole pre-existing copy of its instance that no earlier install in this batch took
// (a config-URL re-save replaces it), else -1 to append.
export function findInstallSlot(addons: AddonDescriptor[], incoming: AddonDescriptor, preExisting: number, taken: ReadonlySet<number>): number {
  const list = Array.isArray(addons) ? addons : []
  const candidate = incoming && typeof incoming === 'object' ? incoming : ({} as AddonDescriptor)
  const takenSet = taken && typeof taken.has === 'function' ? taken : new Set<number>()
  const urlKey = getAddonUrlKey(typeof candidate.transportUrl === 'string' ? candidate.transportUrl : '')
  const exact = list.findIndex(addon => getAddonUrlKey(typeof addon?.transportUrl === 'string' ? addon.transportUrl : '') === urlKey)
  if (exact >= 0) return exact
  const instanceKey = getAddonInstanceKey(candidate)
  const same: number[] = []
  const limit = typeof preExisting === 'number' && preExisting > 0 ? preExisting : 0
  for (let i = 0; i < limit; i++) {
    const entry = list[i]
    if (!entry || typeof entry !== 'object') continue
    if (getAddonInstanceKey(entry) === instanceKey) same.push(i)
  }
  return same.length === 1 && !takenSet.has(same[0]) ? same[0] : -1
}

// Batch form of findInstallSlot: the url/instance indexes are built once per
// account and kept current as the caller appends or replaces entries.
export interface InstallSlotFinder {
  find(incoming: AddonDescriptor, taken: ReadonlySet<number>): number
  append(addon: AddonDescriptor): void
  replace(index: number, addon: AddonDescriptor): void
}

function pushSorted(buckets: Map<string, number[]>, key: string, index: number): void {
  const bucket = buckets.get(key)
  if (!bucket) { buckets.set(key, [index]); return }
  let lo = 0
  let hi = bucket.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (bucket[mid] < index) lo = mid + 1
    else hi = mid
  }
  bucket.splice(lo, 0, index)
}

function removeFromBucket(buckets: Map<string, number[]>, key: string, index: number): void {
  const bucket = buckets.get(key)
  if (!bucket) return
  const at = bucket.indexOf(index)
  if (at >= 0) bucket.splice(at, 1)
  if (bucket.length === 0) buckets.delete(key)
}

export function createInstallSlotFinder(initial: AddonDescriptor[], preExisting: number): InstallSlotFinder {
  const urlBuckets = new Map<string, number[]>()
  const instanceBuckets = new Map<string, number[]>()
  const urlKeyAt: string[] = []
  const instanceKeyAt: string[] = []
  let length = initial.length

  for (let i = 0; i < initial.length; i++) {
    const urlKey = getAddonUrlKey(initial[i].transportUrl)
    urlKeyAt[i] = urlKey
    pushSorted(urlBuckets, urlKey, i)
    if (i < preExisting) {
      const instanceKey = getAddonInstanceKey(initial[i])
      instanceKeyAt[i] = instanceKey
      pushSorted(instanceBuckets, instanceKey, i)
    }
  }

  return {
    find(incoming, taken) {
      const exact = urlBuckets.get(getAddonUrlKey(incoming.transportUrl))?.[0]
      if (exact !== undefined) return exact
      const same = instanceBuckets.get(getAddonInstanceKey(incoming))
      return same && same.length === 1 && !taken.has(same[0]) ? same[0] : -1
    },
    append(addon) {
      const index = length++
      const urlKey = getAddonUrlKey(addon.transportUrl)
      urlKeyAt[index] = urlKey
      pushSorted(urlBuckets, urlKey, index)
    },
    replace(index, addon) {
      const oldUrl = urlKeyAt[index]
      if (oldUrl !== undefined) removeFromBucket(urlBuckets, oldUrl, index)
      const urlKey = getAddonUrlKey(addon.transportUrl)
      urlKeyAt[index] = urlKey
      pushSorted(urlBuckets, urlKey, index)
      if (index >= preExisting) return
      const oldInstance = instanceKeyAt[index]
      if (oldInstance !== undefined) removeFromBucket(instanceBuckets, oldInstance, index)
      const instanceKey = getAddonInstanceKey(addon)
      instanceKeyAt[index] = instanceKey
      pushSorted(instanceBuckets, instanceKey, index)
    },
  }
}
