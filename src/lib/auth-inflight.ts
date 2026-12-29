// Synchronous in-flight guard for the login/register form handlers.
// React state (setLoading/setIsRegistering) renders asynchronously, so a
// second Enter/click in the same tick - or during the chunk-load await before
// any state is set - must be rejected synchronously, before any side effect
// (seq bump, session-key teardown, device deactivation) of the first attempt
// can be disturbed. Token pattern: tryEnter hands out an opaque token to the
// winner only; release(token) clears the guard only if still held by that
// token, so a stale finally can never free a newer attempt's guard.
export interface AuthFlightGuard {
    tryEnter: () => object | null
    release: (token: object) => void
    readonly busy: boolean
}

export function createAuthFlightGuard(): AuthFlightGuard {
    let active: object | null = null
    return {
        tryEnter() {
            if (active) return null
            const token: object = {}
            active = token
            return token
        },
        release(token: object) {
            if (active === token) active = null
        },
        get busy() {
            return active !== null
        },
    }
}
