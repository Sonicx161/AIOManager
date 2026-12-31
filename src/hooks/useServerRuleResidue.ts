import { useEffect, useMemo, useState } from 'react'
import { apiFetch } from '@/lib/http-client'
import { fetchServerResidueShared, forgetServerResidue } from '@/lib/account-server-cleanup'
import type { FailoverRule } from '@/store/failoverStore'

interface ResidueRule {
  ruleId: string
  accountId: string
  platform?: string
  connectionId?: string | null
}

async function fetchResidue(serverUrl: string, owner: string): Promise<ResidueRule[]> {
  const residue = await fetchServerResidueShared({
    serverUrl,
    owner,
    load: () => apiFetch<{ rules?: ResidueRule[] }>('/accounts/server-residue', { baseUrl: serverUrl }).then(result => {
      if (!result.ok || !Array.isArray(result.data?.rules)) throw new Error('server-residue fetch failed')
      return result.data
    }),
  })
  const rules = (residue as { rules?: unknown } | null)?.rules
  return (Array.isArray(rules) ? rules : []).filter((rule): rule is ResidueRule =>
    !!rule && typeof rule === 'object' && typeof (rule as ResidueRule).ruleId === 'string' && !!(rule as ResidueRule).ruleId
    && typeof (rule as ResidueRule).accountId === 'string' && !!(rule as ResidueRule).accountId)
}

export function useServerRuleResidue(owner: string, signedIn: boolean, serverUrl: string, certifiedAccountIds: string[] | null): { rules: FailoverRule[]; forget: (ruleId: string) => void } {
  const [snapshot, setSnapshot] = useState<{ owner: string; serverUrl: string; rules: ResidueRule[] } | null>(null)
  const accountKey = useMemo(
    () => certifiedAccountIds ? JSON.stringify([...certifiedAccountIds].sort()) : null,
    [certifiedAccountIds],
  )
  useEffect(() => {
    if (!signedIn || accountKey === null) return
    const abort = new AbortController()
    void fetchResidue(serverUrl, owner).then(rules => {
      if (abort.signal.aborted) return
      setSnapshot({ owner, serverUrl, rules })
    }).catch(() => {})
    return () => abort.abort()
  }, [owner, signedIn, serverUrl, accountKey])
  const forget = (ruleId: string) => {
    if (accountKey !== null) forgetServerResidue(serverUrl, owner)
    setSnapshot(previous => previous?.owner === owner && previous.serverUrl === serverUrl
      ? { ...previous, rules: previous.rules.filter(rule => rule.ruleId !== ruleId) } : previous)
  }
  const rules = useMemo<FailoverRule[]>(() => {
    if (!signedIn || certifiedAccountIds === null || !snapshot || snapshot.owner !== owner || snapshot.serverUrl !== serverUrl) return []
    const live = new Set(certifiedAccountIds)
    return snapshot.rules.filter(rule => !live.has(rule.accountId)).map(rule => ({
      id: rule.ruleId,
      accountId: rule.accountId,
      priorityChain: [],
      isActive: false,
      status: 'idle',
      platform: rule.platform,
      connectionId: rule.connectionId || undefined,
    }))
  }, [signedIn, certifiedAccountIds, snapshot, owner, serverUrl])
  return { rules, forget }
}
