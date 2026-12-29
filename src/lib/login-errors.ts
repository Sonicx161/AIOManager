export const CREDENTIALS_INCORRECT = 'The UUID or password is incorrect. Check both and try again.'

// The server answers an unknown UUID and a wrong password with the same 401.
export function signInErrorMessage(raw: string): string {
    return /^Incorrect Password\b/i.test(raw.trim()) ? CREDENTIALS_INCORRECT : raw
}

export type SignInField = 'uuid' | 'password'

export function firstMissingSignInField(uuid: string, password: string): SignInField | null {
    if (!uuid.trim()) return 'uuid'
    if (!password) return 'password'
    return null
}

// Canonical-UUID only canonical UUIDs are case-folded. UI-created accounts are always
// lowercase (crypto.randomUUID), so an uppercase paste is repaired; custom
// non-UUID handles are stored case-sensitively by the server and must be
// returned untouched (trimmed only, matching prior onChange behaviour).
const CANONICAL_UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

export function normalizeLoginId(value: string): string {
    const t = value.trim()
    return CANONICAL_UUID.test(t) ? t.toLowerCase() : t
}

// Retry-After parse a Retry-After header (delta-seconds or HTTP-date), clamped.
// The 429 comes from the pre-auth limiter, so this message adds no oracle.
export function tooManyAttemptsMessage(retryAfter: string | null, now = Date.now()): string {
    const generic = 'Too many attempts. Wait a moment and try again.'
    const raw = retryAfter?.trim()
    if (!raw) return generic
    const clamp = (n: number) => Math.min(3600, Math.max(1, Math.ceil(n)))
    const delta = Number(raw)
    if (Number.isFinite(delta)) {
        return delta > 0 ? `Too many attempts. Wait ${clamp(delta)} seconds and try again.` : generic
    }
    if (/^[+-]/.test(raw)) return generic
    const dateMs = Date.parse(raw)
    if (Number.isFinite(dateMs) && dateMs > now) return `Too many attempts. Wait ${clamp((dateMs - now) / 1000)} seconds and try again.`
    return generic
}

// Insecure-context insecure contexts cannot run any crypto.subtle flow. localhost /
// 127.0.0.1 are exempt (browsers treat loopback as secure anyway).
export const SECURE_CONTEXT_REQUIRED = 'Secure connection required. Open AIOManager over HTTPS (or localhost) - browser encryption is unavailable on this connection.'

export function insecureContextBlocked(isSecureContext: boolean, hostname: string): boolean {
    return !isSecureContext && hostname !== 'localhost' && hostname !== '127.0.0.1'
}

// Post-200 cloud-read failure. Deliberately contains neither "password"
// nor "decrypt" (nor session-restore substrings) so LoginPage does not
// relabel it as a wrong password; the server already accepted the password.
export const CLOUD_DATA_UNREADABLE_MESSAGE = 'Your sign-in was accepted, but the stored cloud data could not be read. It may be damaged - sign in on a device that still has your data loaded and sync from there to repair the cloud copy.'
