import { decrypt } from '../crypto.js'
import { FALLBACK_KEYS } from '../keys.js'
import { addonActionUrlKey } from './addon-actions.js'

export class CanonicalHoldError extends Error {
    constructor(reason) {
        super(`Canonical review hold is unreadable (${reason})`)
        this.name = 'CanonicalHoldError'
    }
}

export function addonHoldKey(addon) {
    return addonActionUrlKey(addon?.transportUrl || addon?.url)
}

export function resolveCanonicalPositions(keys, addons) {
    const remaining = new Set(keys)
    const positions = []
    addons.forEach((addon, index) => {
        if (remaining.delete(addonHoldKey(addon))) positions.push(index)
    })
    return positions
}

export function readCanonicalHold(rawHold) {
    if (rawHold == null) return null
    const plaintext = decrypt(rawHold, FALLBACK_KEYS)
    if (!plaintext) throw new CanonicalHoldError('decrypt')
    const value = JSON.parse(plaintext)
    if (!value || typeof value.id !== 'string' || !value.id || !Array.isArray(value.keys)
        || !value.keys.length || value.keys.some(key => typeof key !== 'string' || !key)) {
        throw new CanonicalHoldError('shape')
    }
    return value
}

export function activeCanonicalReview(rawHold, addons) {
    if (rawHold == null) return null
    const list = Array.isArray(addons) ? addons : []
    let hold
    try {
        hold = readCanonicalHold(rawHold)
    } catch {
        return { id: '', positions: list.map((_, index) => index) }
    }
    if (!hold) return null
    const positions = resolveCanonicalPositions(hold.keys, list)
    if (positions.length === 0) return null
    return { id: hold.id, positions }
}
