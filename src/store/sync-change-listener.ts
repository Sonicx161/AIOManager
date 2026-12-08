type Workspace = { id: string; apiPath: string }
type ListenerHost = {
    workspace: () => Workspace | null
    revision: () => string | null
    headers: () => Promise<Record<string, string>>
    pull: (note: unknown, signal: AbortSignal) => Promise<void>
    directNote?: boolean
}

const BASE_RETRY_MS = 1000
const MAX_RETRY_MS = 30_000

function pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
        const finish = () => {
            clearTimeout(timer)
            signal.removeEventListener('abort', finish)
            resolve()
        }
        const timer = setTimeout(finish, ms)
        signal.addEventListener('abort', finish, { once: true })
        if (signal.aborted) finish()
    })
}

// Exponential backoff with jitter; a Retry-After hint raises the floor.
function retryDelay(attempt: number, retryAfter: string | null): number {
    const hinted = Number(retryAfter)
    const hintedMs = Number.isFinite(hinted) && hinted > 0 ? hinted * 1000 : 0
    const ceiling = Math.min(MAX_RETRY_MS, Math.max(hintedMs, BASE_RETRY_MS * 2 ** Math.min(attempt, 5)))
    return Math.round(ceiling * (0.5 + Math.random() * 0.5))
}

export function createSyncChangeListener(host: ListenerHost) {
    let listening: { workspace: Workspace; controller: AbortController } | null = null
    let ready: (() => void) | null = null

    async function follow({ id, apiPath }: Workspace, signal: AbortSignal) {
        const url = `${apiPath}/sync/${encodeURIComponent(id)}/changed`
        let attempt = 0
        while (!signal.aborted) {
            const after = host.revision()
            if (!after) {
                await new Promise<void>(resolve => {
                    const resume = () => {
                        if (ready === resume) ready = null
                        signal.removeEventListener('abort', resume)
                        resolve()
                    }
                    ready = resume
                    signal.addEventListener('abort', resume, { once: true })
                })
                continue
            }
            try {
                const headers = await host.headers()
                if (signal.aborted) return
                const response = await fetch(`${url}?after=${encodeURIComponent(after)}`, {
                    headers: host.directNote ? { ...headers, 'x-sync-direct-note': '1' } : headers,
                    signal: AbortSignal.any([signal, AbortSignal.timeout(14_000)]),
                    cache: 'no-store',
                })
                if (signal.aborted) return
                if ([401, 403, 404].includes(response.status)) return
                if (response.status === 204) {
                    // A plain timeout just re-polls. A Retry-After means saturation,
                    // so back off instead of hammering the long-poll.
                    const retryAfter = response.headers.get('retry-after')
                    if (retryAfter) await pause(retryDelay(attempt++, retryAfter), signal)
                    else attempt = 0
                    continue
                }
                if (response.status === 429) {
                    await pause(retryDelay(attempt++, response.headers.get('retry-after')), signal)
                    continue
                }
                if (response.status !== 200) {
                    await pause(retryDelay(attempt++, response.headers.get('retry-after')), signal)
                    continue
                }
                attempt = 0
                const notice = await response.json()
                if (notice?.changed === true) {
                    if (!signal.aborted && host.revision() === after) await host.pull(notice.note, signal)
                    if (host.revision() !== after) continue
                }
            } catch {
                // Retry the current revision after a network failure or interruption.
                await pause(retryDelay(attempt++, null), signal)
            }
        }
    }

    return () => {
        const workspace = host.workspace()
        if (listening && workspace?.id === listening.workspace.id && workspace.apiPath === listening.workspace.apiPath) {
            if (host.revision()) ready?.()
            return
        }
        listening?.controller.abort()
        listening = null
        if (!workspace) return
        const controller = new AbortController()
        listening = { workspace, controller }
        void follow(workspace, controller.signal)
    }
}
