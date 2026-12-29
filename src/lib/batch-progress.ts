// Accurate per-batch progress: completed counts only work that has
// actually settled in the current batch, never active concurrency.
export interface BatchProgress {
  total: number
  completed: number
  label: string
}

export function startBatchProgress(total: number, label: string): BatchProgress {
  return { total: Math.max(0, total), completed: 0, label }
}

export function settleBatchItem(batch: BatchProgress): BatchProgress {
  if (batch.total <= 0) return batch
  return { ...batch, completed: Math.min(batch.total, batch.completed + 1) }
}

export function batchPercent(batch: BatchProgress): number {
  if (batch.total <= 0) return 0
  return Math.round((Math.min(batch.completed, batch.total) / batch.total) * 100)
}

// Tiny subscribable stores, kept out of any list parent's React state so a
// per-account settle tick re-renders only the progress capsule subscribed
// to it (via useSyncExternalStore), never every account card around it.
type Listener = () => void

function createSubscribableStore<T>(initial: T) {
  let state = initial
  const listeners = new Set<Listener>()
  return {
    subscribe(listener: Listener): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot(): T {
      return state
    },
    set(next: T | ((current: T) => T)) {
      const resolved = typeof next === 'function'
        ? (next as (current: T) => T)(state)
        : next
      if (Object.is(resolved, state)) return
      state = resolved
      for (const listener of [...listeners]) listener()
    },
  }
}

const batchStore = createSubscribableStore<BatchProgress | null>(null)

// Generation + timer ownership lives in the shared store (module scope), not
// in any component instance: unmount/remount cannot orphan a pending clear,
// and beginning a new operation cancels the previous operation's timer.
let batchGeneration = 0
let batchClearTimer: ReturnType<typeof setTimeout> | null = null

function cancelBatchClearTimer(): void {
  if (batchClearTimer !== null) {
    clearTimeout(batchClearTimer)
    batchClearTimer = null
  }
}

export function subscribeBatchProgress(listener: Listener): () => void {
  return batchStore.subscribe(listener)
}

export function getBatchProgressSnapshot(): BatchProgress | null {
  return batchStore.getSnapshot()
}

export function getBatchProgressGeneration(): number {
  return batchGeneration
}

export function setBatchProgress(next: BatchProgress | null | ((current: BatchProgress | null) => BatchProgress | null), expectedGeneration?: number): boolean {
  if (expectedGeneration !== undefined && expectedGeneration !== batchGeneration) return false
  if (expectedGeneration === undefined) {
    // Unguarded writes are a new operation/resync: supersede pending clears.
    cancelBatchClearTimer()
    batchGeneration += 1
  }
  batchStore.set(next as BatchProgress | null | ((current: BatchProgress | null) => BatchProgress | null))
  return true
}

export function beginBatchProgress(total: number, label: string): number {
  cancelBatchClearTimer()
  batchGeneration += 1
  batchStore.set(startBatchProgress(total, label))
  return batchGeneration
}

export function settleStoredBatchItem(expectedGeneration?: number): boolean {
  if (expectedGeneration !== undefined && expectedGeneration !== batchGeneration) return false
  let applied = false
  batchStore.set(current => {
    if (!current || current.completed >= current.total) return current
    applied = true
    return settleBatchItem(current)
  })
  return applied
}

export function clearBatchProgress(expectedGeneration?: number): boolean {
  if (expectedGeneration !== undefined && expectedGeneration !== batchGeneration) return false
  cancelBatchClearTimer()
  batchGeneration += 1
  batchStore.set(null)
  return true
}

// Generation-fenced delayed clear: captures the expected generation, cancels
// any prior timer for this channel, and only clears if that generation is
// still current when the timer fires.
export function scheduleBatchClear(expectedGeneration: number, delayMs: number): boolean {
  if (expectedGeneration !== batchGeneration) return false
  cancelBatchClearTimer()
  batchClearTimer = setTimeout(() => {
    batchClearTimer = null
    if (expectedGeneration !== batchGeneration) return
    batchGeneration += 1
    batchStore.set(null)
  }, Math.max(0, delayMs))
  return true
}

export type AccountUpdateStatus = 'idle' | 'running' | 'cancelling' | 'complete' | 'cancelled' | 'error'

export interface AccountUpdateProgressState {
  status: AccountUpdateStatus
  current: number
  total: number
  label: string
  detail?: string
}

export const IDLE_ACCOUNT_UPDATE_PROGRESS: AccountUpdateProgressState = {
  status: 'idle',
  current: 0,
  total: 0,
  label: '',
}

const accountUpdateStore = createSubscribableStore<AccountUpdateProgressState>(IDLE_ACCOUNT_UPDATE_PROGRESS)

export function subscribeAccountUpdateProgress(listener: Listener): () => void {
  return accountUpdateStore.subscribe(listener)
}

export function getAccountUpdateProgressSnapshot(): AccountUpdateProgressState {
  return accountUpdateStore.getSnapshot()
}

let accountUpdateGeneration = 0
let accountUpdateClearTimer: ReturnType<typeof setTimeout> | null = null

function cancelAccountUpdateClearTimer(): void {
  if (accountUpdateClearTimer !== null) {
    clearTimeout(accountUpdateClearTimer)
    accountUpdateClearTimer = null
  }
}

export function getAccountUpdateProgressGeneration(): number {
  return accountUpdateGeneration
}

export function setAccountUpdateProgress(next: AccountUpdateProgressState, expectedGeneration?: number): boolean {
  if (expectedGeneration !== undefined && expectedGeneration !== accountUpdateGeneration) return false
  if (expectedGeneration === undefined) {
    // Unguarded writes supersede pending clears; a new running state is a
    // new operation and bumps the generation so stale holders lose.
    cancelAccountUpdateClearTimer()
    if (next.status === 'running' || next.status === 'idle') accountUpdateGeneration += 1
  } else if (next.status === 'running') {
    cancelAccountUpdateClearTimer()
  }
  accountUpdateStore.set(next)
  return true
}

export function beginAccountUpdateProgress(next: AccountUpdateProgressState): number {
  cancelAccountUpdateClearTimer()
  accountUpdateGeneration += 1
  accountUpdateStore.set(next)
  return accountUpdateGeneration
}

export function clearAccountUpdateProgress(expectedGeneration?: number): boolean {
  if (expectedGeneration !== undefined && expectedGeneration !== accountUpdateGeneration) return false
  cancelAccountUpdateClearTimer()
  accountUpdateGeneration += 1
  accountUpdateStore.set(IDLE_ACCOUNT_UPDATE_PROGRESS)
  return true
}

// Generation-fenced delayed reset, owned by the store so component
// unmount/remount neither orphans nor double-schedules it.
export function scheduleAccountUpdateClear(expectedGeneration: number, delayMs: number): boolean {
  if (expectedGeneration !== accountUpdateGeneration) return false
  cancelAccountUpdateClearTimer()
  accountUpdateClearTimer = setTimeout(() => {
    accountUpdateClearTimer = null
    if (expectedGeneration !== accountUpdateGeneration) return
    accountUpdateGeneration += 1
    accountUpdateStore.set(IDLE_ACCOUNT_UPDATE_PROGRESS)
  }, Math.max(0, delayMs))
  return true
}
