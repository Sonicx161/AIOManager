const DEFAULT_MAX_WAITERS = 512
const DEFAULT_MAX_PER_WORKSPACE = 8
const DEFAULT_WAIT_MS = 10_000

export function createSyncChangeWaiters({
    maxWaiters = DEFAULT_MAX_WAITERS,
    maxPerWorkspace = DEFAULT_MAX_PER_WORKSPACE,
    waitMs = DEFAULT_WAIT_MS,
} = {}) {
    const workspaces = new Map()
    let active = 0

    function wait(id, response) {
        const current = workspaces.get(id) ?? new Set()
        if (active >= maxWaiters || current.size >= maxPerWorkspace) return null
        let resolve
        const promise = new Promise(done => { resolve = done })
        const finish = changed => {
            if (!current.delete(finish)) return
            clearTimeout(timeout)
            response.off('close', onClose)
            if (current.size === 0) workspaces.delete(id)
            active--
            resolve(changed)
        }
        const onClose = () => finish(false)
        const timeout = setTimeout(onClose, waitMs)
        current.add(finish)
        workspaces.set(id, current)
        active++
        response.once('close', onClose)
        if (response.destroyed) onClose()
        return { promise, cancel: onClose }
    }

    return {
        wait,
        notify: (id, edit = true) => workspaces.get(id)?.forEach(finish => finish(edit)),
        close: () => workspaces.forEach(current => current.forEach(finish => finish(false))),
        get size() { return active },
    }
}
