import { useEffect, useState } from 'react'
import { checkPmdbKeyConfigured } from '@/lib/pmdb-list-publisher'

/** True once a PMDB key is configured; polls briefly after mount, then stops. */
export function usePmdbKeyConfigured(): boolean {
  const [hasPmdbKey, setHasPmdbKey] = useState(false)

  useEffect(() => {
    let cancelled = false
    const check = async (attempt: number) => {
      const result = await checkPmdbKeyConfigured()
      if (cancelled) return
      if (result) { setHasPmdbKey(true); return }
      if (attempt < 5) setTimeout(() => check(attempt + 1), 1500 * (attempt + 1))
    }
    check(0)
    return () => { cancelled = true }
  }, [])

  return hasPmdbKey
}
