import type { AccountAddonState } from '@/types/saved-addon'

// Coalesces account-addon-state updates from a bulk sweep into one store commit
// and one storage write. The applier is registered by the addon store.
type AccountStateApplier = (states: Map<string, AccountAddonState>, dirty: boolean, isCurrent: () => boolean) => Promise<void> | void

let applier: AccountStateApplier | null = null
let batchDepth = 0
let pending = new Map<string, AccountAddonState>()
let pendingDirty = false
let flushChain: Promise<void> = Promise.resolve()
// A reset (logout, workspace switch) bumps this. Work that started before it can
// no longer commit or write, even if it finishes after the new session loaded.
let generation = 0
let batchGeneration: number | null = null

export function accountStateGeneration(): number {
  return generation
}

export function registerAccountStateApplier(fn: AccountStateApplier | null): void {
  applier = fn
}

// expectedGeneration is the generation the caller started under. A caller that
// outlived a reset is dropped silently instead of landing in the new session.
export function queueAccountState(accountId: string, state: AccountAddonState, dirty: boolean, expectedGeneration: number = generation): void {
  if (expectedGeneration !== generation) return
  pending.set(accountId, state)
  if (dirty) pendingDirty = true
}

// A queued state is visible to later work in the same batch before it is committed.
export function pendingAccountState(accountId: string): AccountAddonState | undefined {
  return pending.get(accountId)
}

export function isAccountStateBatched(expectedGeneration?: number): boolean {
  if (batchDepth === 0) return false
  return expectedGeneration === undefined || expectedGeneration === generation
}

export function beginAccountStateBatch(): number {
  if (batchDepth === 0) batchGeneration = generation
  batchDepth++
  return batchGeneration ?? generation
}

export function endAccountStateBatch(expectedGeneration?: number): Promise<void> {
  const startedAt = expectedGeneration ?? batchGeneration
  // A reset during the batch voids it: drop rather than flush into the new session.
  if (startedAt === null || startedAt !== generation) return Promise.resolve()
  if (batchDepth > 0) batchDepth--
  if (batchDepth > 0) return Promise.resolve()
  batchGeneration = null
  return flushAccountStates(startedAt)
}

export function flushAccountStates(expectedGeneration: number = generation): Promise<void> {
  // Never let a stale caller consume the new generation's queue.
  if (expectedGeneration !== generation) return Promise.resolve()
  const startedAt = expectedGeneration
  const run = flushChain.then(async () => {
    if (startedAt !== generation || pending.size === 0 || !applier) return
    const states = pending
    const dirty = pendingDirty
    pending = new Map()
    pendingDirty = false
    await applier(states, dirty, () => startedAt === generation)
  })
  // Keep the chain usable after a failed write; the caller still sees the error.
  flushChain = run.catch(() => {})
  return run
}

export async function withAccountStateBatch<T>(fn: (generation: number) => Promise<T> | T): Promise<T> {
  const startedAt = beginAccountStateBatch()
  try {
    return await fn(startedAt)
  } finally {
    await endAccountStateBatch(startedAt)
  }
}

export function resetAccountStateBatch(): void {
  generation++
  pending = new Map()
  pendingDirty = false
  batchDepth = 0
  batchGeneration = null
}
