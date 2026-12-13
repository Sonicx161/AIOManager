import { normalizeAddonUrl } from '../../utils/addon-url.js'
import { maskContext, truncateUrl } from '../../utils/log-helpers.js'
import { urlRef } from './url-ref.js'
import { applyOneActiveFlags, preserveLiveMembers } from '../one-active.js'

const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Same-instance key for the one config layout we understand:
// /stremio/<uuid>/<opaque config>/manifest.json. Only the opaque config is ignored;
// origin, port, route and uuid are kept exactly. Unknown layouts return null so
// they are never folded.
function anchoredConfigIdentity(url) {
    if (!url) return null
    let parsed
    try { parsed = new URL(String(url).replace(/^stremio:\/\//i, 'https://')) } catch { return null }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    // normalized comparison keys have already dropped /manifest.json
    const match = parsed.pathname.match(/^(\/stremio)\/([^/]+)\/([^/]+)(?:\/manifest\.json)?$/)
    if (!match) return null
    const [, route, uuid] = match
    if (!UUID_SEGMENT.test(uuid)) return null
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${parsed.port ? `:${parsed.port}` : ''}|${route}/${uuid.toLowerCase()}`
}

export function createMerge({ fastify, stremioDriver, checkAddonHealthInternal, recordFailoverHistory, isSubstantial, fetchManifestRaw, siblingChainPlans = null, runtimeState = null, loadStremioExcludedUrls = null, loadExcludedUrls = null, cycleCache = null }) {
    // retainedUrls: chain members owned by other rules of the account (sibling plans),
    // preserved/contested URLs, and URLs deliberately excluded from Stremio by destination
    // policy. They are legitimately absent from a live Stremio read and must never be pruned.
    const mergeAddons = (localAddons, remoteAddons, managedChain = [], retainedUrls = []) => {
        const liveRemote = remoteAddons || [];
        const remoteAddonMap = new Map(liveRemote.map(a => [normalizeAddonUrl(a.transportUrl).toLowerCase(), a]));
        const remoteIdMap = new Map(liveRemote.filter(a => a.manifest?.id).map(a => [a.manifest.id, a]));
        const processedRemoteNormUrls = new Set();
        const managedChainSet = new Set((managedChain || []).map(u => normalizeAddonUrl(u).toLowerCase()));
        const retainedSet = new Set((retainedUrls || []).map(u => normalizeAddonUrl(u).toLowerCase()));
        // An empty live read cannot prove a removal: keep the stored list (never wipe on it).
        const mayPruneLocalOnly = liveRemote.length > 0;
        const localNormUrlCounts = new Map();
        const localIdsInChain = new Set();
        for (const l of (localAddons || [])) {
            const norm = normalizeAddonUrl(l.transportUrl).toLowerCase();
            localNormUrlCounts.set(norm, (localNormUrlCounts.get(norm) || 0) + 1);
            if (l.manifest?.id && managedChainSet.has(norm)) localIdsInChain.add(l.manifest.id);
        }
        const finalAddons = [];

        const isObsoleteGhost = (remoteAddon) => {
            if (managedChain.length === 0) return false;
            const normRemote = normalizeAddonUrl(remoteAddon.transportUrl).toLowerCase();
            const id = remoteAddon.manifest?.id;
            if (!id) return false;

            if (managedChainSet.has(normRemote)) return false;

            return localIdsInChain.has(id);
        };

        (localAddons || []).forEach(localAddon => {
            const normLocal = normalizeAddonUrl(localAddon.transportUrl).toLowerCase()
            const idLocal = localAddon.manifest?.id

            let remoteAddon = remoteAddonMap.get(normLocal);

            if (!remoteAddon && idLocal) {
                const potentialSwap = remoteIdMap.get(idLocal)
                if (potentialSwap) {
                    const swapNorm = normalizeAddonUrl(potentialSwap.transportUrl).toLowerCase()
                    const isClaimedByExactUrl = (localNormUrlCounts.get(swapNorm) || 0) > (normLocal === swapNorm ? 1 : 0)
                    if (!isClaimedByExactUrl) {
                        remoteAddon = potentialSwap
                    }
                }
            }

            if (remoteAddon) {
                const remoteManifest = remoteAddon.manifest;
                const localManifest = localAddon.manifest;
                const useLocalManifest = isSubstantial(localManifest) && !isSubstantial(remoteManifest);

                finalAddons.push({
                    ...remoteAddon,
                    transportUrl: localAddon.transportUrl,
                    manifest: useLocalManifest ? localManifest : remoteManifest,
                    flags: {
                        ...(remoteAddon.flags || {}),
                        protected: localAddon.flags?.protected,
                        enabled: localAddon.flags?.enabled ?? true
                    },
                    metadata: localAddon.metadata
                });
                processedRemoteNormUrls.add(normalizeAddonUrl(remoteAddon.transportUrl).toLowerCase());
            } else if (!mayPruneLocalOnly || localAddon.flags?.enabled === false || managedChainSet.has(normLocal) || retainedSet.has(normLocal)) {
                // Keep stored entries that are legitimately absent from Stremio: disabled
                // addons (filtered out before Stremio writes, so never resurrected there),
                // Autopilot-managed chain/sibling/preserved members, and destination-policy
                // exclusions. Enabled unrelated addons removed from Stremio are dropped.
                finalAddons.push(localAddon);
            }
        });

        liveRemote.forEach(remoteAddon => {
            const normRemote = normalizeAddonUrl(remoteAddon.transportUrl).toLowerCase()
            if (!processedRemoteNormUrls.has(normRemote)) {
                if (isObsoleteGhost(remoteAddon)) {
                    fastify.log.info({ category: 'Sync' }, `[Merge] Skipping ghost addon: ${urlRef(normRemote)} (Replaced by chain member)`)
                    return;
                }
                finalAddons.push(remoteAddon);
            }
        });

        return finalAddons
    }

    /**
     * Sync to Stremio (Manager-Mirror Mode).
     * Behaves exactly like the Manager's toggle buttons.
     */
    const buildReconciledList = async (authKey, chain, activeUrl, accountId, ruleId, storedAddonList = [], forceReinstall = false, ownerSyncUser = undefined, connectionId = undefined, { authoritativeMembership = false } = {}) => {
        const liveReadKey = `${accountId}\0${connectionId || ''}\0${authKey}`
        let liveRead = cycleCache?.liveRead.get(liveReadKey)
        if (!liveRead) {
            liveRead = Promise.resolve().then(() => stremioDriver.readAddons(authKey, { repairNull: false }))
            if (cycleCache) {
                cycleCache.liveRead.set(liveReadKey, liveRead)
                liveRead.catch(() => cycleCache.liveRead.delete(liveReadKey))
            }
        }
        const remoteAddons = await liveRead
        // The platform-neutral loader takes a connection object; the legacy Stremio
        // loader keeps its exact `(accountId, syncUser, authKey, connectionId)` signature.
        const stremioExcluded = loadExcludedUrls
            ? [...(await loadExcludedUrls(accountId, ownerSyncUser, { platform: 'stremio', id: connectionId, credentials: { authKey } }) || [])]
            : loadStremioExcludedUrls
                ? [...(await loadStremioExcludedUrls(accountId, ownerSyncUser, authKey, connectionId) || [])]
                : []

        const plans = siblingChainPlans ? await siblingChainPlans(accountId, ruleId, chain, ownerSyncUser, null, storedAddonList) : []
        if (plans.readFailed) throw new Error('Sibling rule state could not be read safely. Enforcement will retry.')
        const preserved = plans.contestedUrls || []
        // Other rules' chains are managed too: keep their stored members from being pruned
        // as "unrelated" when the live read does not carry them yet.
        const siblingManagedUrls = plans.flatMap(plan => [...(plan.urls || []), plan.target]).filter(Boolean)
        const held = runtimeState?.conflicts.getHold(ruleId)
        if (preserved.includes(normalizeAddonUrl(activeUrl))) {
            const code = held ? 'contested_by_other_writer' : 'chain_overlap'
            const message = held ? 'Another writer keeps changing these addons. Enforcement is paused.' : 'This addon belongs to multiple Autopilot rules. Remove it from one.'
            runtimeState?.setRuleCheckError(ruleId, accountId, code, message, held || { affectedRefs: (plans.overlapUrls || []).map(url => urlRef(url)) })
            throw Object.assign(new Error(message), { code })
        }
        chain = chain.filter(url => !preserved.includes(normalizeAddonUrl(url)))
        const normalizedChain = chain.map(u => normalizeAddonUrl(u).toLowerCase());
        const normalizedChainSet = new Set(normalizedChain);
        const normalizedActive = normalizeAddonUrl(activeUrl).toLowerCase();
        // Both the filtered chain above and siblingChainPlans omit protected URLs.
        // Keep this rule first so a held echo can still order its siblings.
        const managedChains = [{ urls: chain, target: activeUrl }, ...plans]

        // The saved hub already contains the complete membership, order and
        // destination metadata. A provider read is only a comparison for dispatch.
        if (authoritativeMembership) {
            if (!storedAddonList.some(a => normalizeAddonUrl(a.transportUrl).toLowerCase() === normalizedActive)) {
                throw Object.assign(new Error('The selected addon is missing from the saved library'), { code: 'missing_chain_target' })
            }
            const { list } = applyOneActiveFlags(storedAddonList, normalizedChain, normalizedActive, preserved)
            return { canonical: preserveLiveMembers(list, remoteAddons, preserved), remoteAddons, normalizedActive, preserveUrls: preserved, managedChains }
        }

        // Only legacy snapshots need provider reconciliation and variant recovery.
        const baseAddonList = (storedAddonList && storedAddonList.length > 0)
            ? [...storedAddonList]
            : [...remoteAddons]; // empty canonical: the live collection seeds the order

        // Indexes preserve first-match order; baseNormSet must grow with every push below.
        const remoteByNormUrl = new Map();
        for (const a of remoteAddons) {
            const key = normalizeAddonUrl(a.transportUrl).toLowerCase();
            if (!remoteByNormUrl.has(key)) remoteByNormUrl.set(key, a);
        }
        const storedByNormUrl = new Map();
        const storedIdsByNormUrl = new Map();
        for (const s of storedAddonList || []) {
            const key = normalizeAddonUrl(s.transportUrl).toLowerCase();
            if (!storedByNormUrl.has(key)) storedByNormUrl.set(key, s);
            if (s.manifest?.id) {
                if (!storedIdsByNormUrl.has(key)) storedIdsByNormUrl.set(key, new Set());
                storedIdsByNormUrl.get(key).add(s.manifest.id);
            }
        }
        const baseNormSet = new Set(baseAddonList.map(a => normalizeAddonUrl(a.transportUrl).toLowerCase()));
        // Only rows present before the chain loop can be replaced in place; a row appended
        // for an earlier chain entry is never a variant source for a later one.
        const initialBaseCount = baseAddonList.length;
        // Same protection sets mergeAddons receives: never replace a row another rule,
        // a contested URL or a destination exclusion owns.
        const replacementRetained = new Set([...preserved, ...siblingManagedUrls, ...stremioExcluded].map(u => normalizeAddonUrl(u).toLowerCase()));

        for (let idx = 0; idx < normalizedChain.length; idx++) {
            const normUrl = normalizedChain[idx];
            const exists = baseNormSet.has(normUrl);
            if (!exists) {
                const remote = remoteByNormUrl.get(normUrl);

                const candidateIds = storedIdsByNormUrl.get(normUrl);
                const remoteById = candidateIds
                    ? remoteAddons.find(a => a.manifest?.id && candidateIds.has(a.manifest.id))
                    : undefined;

                const stored = storedByNormUrl.get(normUrl);

                // Autopilot answers from the shared per-target health state; there is no per-call manifest confirm.
                let isHealthy = await checkAddonHealthInternal(chain[idx], 'Autopilot')
                if (!isHealthy) {
                    fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(accountId)}] Skipping restoration for DEAD addon: ${urlRef(chain[idx])}`)
                    continue
                }

                let recoveredManifest = null;
                if (isHealthy) {
                    const currentBest = remote?.manifest || remoteById?.manifest || stored?.manifest;
                    if (!isSubstantial(currentBest)) {
                        fastify.log.info({ category: 'Autopilot' }, `[${maskContext(accountId)}] Restoration Recovery: Attempting manifest fetch for ${urlRef(chain[idx])}`);
                        recoveredManifest = await fetchManifestRaw(chain[idx], accountId);
                        if (recoveredManifest && isSubstantial(recoveredManifest)) {
                            fastify.log.info({ category: 'Autopilot' }, `[${maskContext(accountId)}] Restoration Success! Recovered metadata for ${recoveredManifest.name}`);
                        }
                    }
                }

                // A chain config variant replaces one base row in place only when the
                // chain names this instance once and the base/live groups are each exactly
                // one row. Eligibility is checked after uniqueness, never before.
                let replacement = null
                if (!remote && !remoteById && !forceReinstall) {
                    const chainIdentity = anchoredConfigIdentity(chain[idx])
                    if (chainIdentity) {
                        const chainIdentityCount = normalizedChain.filter(u => anchoredConfigIdentity(u) === chainIdentity).length
                        const liveIdentityRows = remoteAddons.filter(a => anchoredConfigIdentity(a.transportUrl) === chainIdentity)
                        const identityBaseRows = []
                        for (let baseIdx = 0; baseIdx < initialBaseCount; baseIdx++) {
                            const addon = baseAddonList[baseIdx]
                            if (!addon || anchoredConfigIdentity(addon.transportUrl) !== chainIdentity) continue
                            identityBaseRows.push({ index: baseIdx, addon, norm: normalizeAddonUrl(addon.transportUrl).toLowerCase() })
                        }
                        const sole = identityBaseRows.length === 1 ? identityBaseRows[0] : null
                        const live = liveIdentityRows.length === 1 ? liveIdentityRows[0] : null
                        const eligible = Boolean(sole)
                            && Boolean(sole.addon.manifest?.id) && isSubstantial(sole.addon.manifest)
                            && !normalizedChainSet.has(sole.norm)
                            && !replacementRetained.has(sole.norm)
                            && !sole.addon.flags?.protected
                        // Unknown live id is not agreement. A recovered id that contradicts
                        // the candidate or live identity is evidence against replacement.
                        const liveAgrees = eligible && Boolean(live?.manifest?.id) && live.manifest.id === sole.addon.manifest.id
                        const recoveredConflicts = eligible && Boolean(recoveredManifest?.id)
                            && (recoveredManifest.id !== sole.addon.manifest.id
                                || (live?.manifest?.id && recoveredManifest.id !== live.manifest.id))
                        if (chainIdentityCount === 1 && eligible && liveAgrees && !recoveredConflicts) {
                            replacement = sole
                        }
                    }
                }

                if (replacement) {
                    const original = baseAddonList[replacement.index]
                    // Keep order, manifest, flags and metadata; only the config URL moves.
                    baseAddonList[replacement.index] = { ...original, transportUrl: chain[idx] }
                    baseNormSet.delete(replacement.norm)
                    fastify.log.info({ category: 'Autopilot' }, `[${maskContext(accountId)}] Replacing config variant in place: ${urlRef(replacement.norm)} -> ${urlRef(chain[idx])}`)
                } else if (remote) {
                    baseAddonList.push(recoveredManifest ? { ...remote, manifest: recoveredManifest } : remote);
                } else if (remoteById) {
                    fastify.log.info({ category: 'Autopilot' }, `[${maskContext(accountId)}] Recovered manifest for swapped URL: ${urlRef(chain[idx])}`)
                    baseAddonList.push({ ...remoteById, transportUrl: chain[idx], manifest: recoveredManifest || remoteById.manifest });
                } else if (stored && isSubstantial(stored.manifest)) {
                    baseAddonList.push({
                        ...stored,
                        flags: { ...(stored.flags || {}), enabled: false }
                    });
                } else {
                    baseAddonList.push({
                        transportUrl: chain[idx],
                        manifest: {
                            id: `restoring-${accountId}-${idx}`,
                            name: 'Restoring Addon...',
                            version: '1.0.0',
                            types: ['other'],
                            resources: []
                        },
                        flags: { enabled: false },
                        metadata: stored?.metadata || remoteById?.metadata || {}
                    });
                }
                baseNormSet.add(normUrl);
            }
        }

        const updatedLocalAddons = baseAddonList.map(addon => {
            const normalizedUrl = normalizeAddonUrl(addon.transportUrl).toLowerCase()
            if (normalizedChainSet.has(normalizedUrl)) {
                const isTarget = normalizedUrl === normalizedActive
                return {
                    ...addon,
                    flags: { ...(addon.flags || {}), enabled: isTarget }
                }
            }
            return addon
        })

        const mergedAddons = mergeAddons(updatedLocalAddons, remoteAddons, normalizedChain, [...preserved, ...siblingManagedUrls, ...stremioExcluded])

        // The snapshot can drift from the live collection; repair it before writing back
        const mergedIdCounts = new Map()
        mergedAddons.forEach(a => {
            if (a.manifest?.id) mergedIdCounts.set(a.manifest.id, (mergedIdCounts.get(a.manifest.id) || 0) + 1)
        })
        const mergedChainIdMap = new Map()
        mergedAddons.forEach(a => {
            if (!a.manifest?.id || mergedIdCounts.get(a.manifest.id) > 1) return
            const normUrl = normalizeAddonUrl(a.transportUrl).toLowerCase()
            if (normalizedChainSet.has(normUrl)) mergedChainIdMap.set(a.manifest.id, normUrl)
        })
        const drifted = []
        const driftLog = []
        const auditedAddons = mergedAddons.map(addon => {
            const normUrl = normalizeAddonUrl(addon.transportUrl).toLowerCase()
            const effectiveUrl = normalizedChainSet.has(normUrl)
                ? normUrl
                : (addon.manifest?.id && mergedChainIdMap.has(addon.manifest.id) ? mergedChainIdMap.get(addon.manifest.id) : null)
            if (!effectiveUrl) return addon
            const shouldBeEnabled = effectiveUrl === normalizedActive
            if ((addon.flags?.enabled !== false) === shouldBeEnabled) return addon
            drifted.push({ url: truncateUrl(normUrl), effective: truncateUrl(effectiveUrl), enabled: shouldBeEnabled })
            driftLog.push(`${shouldBeEnabled ? 'enabled' : 'disabled'} ${urlRef(normUrl)}${effectiveUrl !== normUrl ? ` (chain: ${urlRef(effectiveUrl)})` : ''}`)
            return { ...addon, flags: { ...(addon.flags || {}), enabled: shouldBeEnabled } }
        })
        if (drifted.length > 0) {
            fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(accountId)}] One-active drift repaired during sync: ${driftLog.join(', ')}`)
            await recordFailoverHistory({ id: ruleId, account_id: accountId }, 'self-healing', `Repaired chain state: ${drifted.map(d => `${d.enabled ? 'enabled' : 'disabled'} ${d.url}`).join(', ')}.`, '', '', { driftRepair: drifted })
        }

        return { canonical: preserveLiveMembers(auditedAddons, remoteAddons, preserved), remoteAddons, normalizedActive, ...(preserved.length > 0 ? { preserveUrls: preserved } : {}), managedChains }
    }

    return { mergeAddons, buildReconciledList }
}
