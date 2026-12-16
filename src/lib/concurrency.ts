export async function mapConcurrent<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  const workerCount = Math.max(1, Math.min(Math.floor(limit) || 1, items.length || 1))
  let nextIndex = 0

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++
      results[index] = await worker(items[index], index)
    }
  }))

  return results
}

export interface Semaphore {
  run<T>(task: () => Promise<T>): Promise<T>
}

/** Runs independent tasks concurrently but returns results in input order. */
export async function allInOrder<T, R>(items: T[], worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  await Promise.all(items.map(async (item, index) => {
    results[index] = await worker(item, index)
  }))
  return results
}

/**
 * Shared permit pool. Nested mapConcurrent pools (per account × per connection)
 * each look bounded on their own but multiply when they run together; one shared
 * semaphore is what actually caps the upstream fan-out.
 */
export function createSemaphore(limit: number): Semaphore {
  const max = Math.max(1, Math.floor(limit) || 1)
  let active = 0
  const waiters: Array<() => void> = []

  const acquire = (): Promise<void> => new Promise(resolve => {
    if (active < max) {
      active++
      resolve()
    } else {
      waiters.push(resolve)
    }
  })

  const release = (): void => {
    const next = waiters.shift()
    // A waiting task inherits the permit; otherwise the permit is freed.
    if (next) next()
    else active--
  }

  return {
    async run<T>(task: () => Promise<T>): Promise<T> {
      await acquire()
      try {
        return await task()
      } finally {
        release()
      }
    },
  }
}
