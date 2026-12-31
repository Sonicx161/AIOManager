import { deleteRecord, getAnyRecord, isRecordExpired, type DeviceRecord } from './device-store.ts'

/**
 * Returns the remembered-device record only when it can silently re-establish a server
 * credential on boot: an IndexedDB-tier record (secret stored locally, unwrap needs no
 * user gesture) that has not expired. PRF records (secret behind a passkey gesture),
 * expired records, and absent records all return null.
 *
 * Used by authStore.initialize: since the remembered-device release the account password
 * is never persisted, so a sessionStorage-restored vault key alone is a credentialless
 * session - every request would carry deriveSyncToken('') and 401 on all password-verified
 * routes. Unlocking the vault on boot requires a device credential that can actually
 * authenticate; otherwise the login gate collects one (password or device tap).
 */
export async function findVaultRestorableDeviceRecord(): Promise<DeviceRecord | null> {
    const record = await getAnyRecord().catch(() => null)
    if (!record?.deviceSecret) return null
    if (isRecordExpired(record)) return null
    return record
}

export interface BootRememberedGateInfo {
    accountUUID: string
    label: string
    deviceId: string
    expiresAt: string
}

/**
 * Zero network gate info for the login screen: one IndexedDB read of the
 * remembered-device record, expired records deleted on the way out. This is
 * the same value device-session getRememberedGateInfo computes, without
 * downloading that chunk (and the sync engine it pulls) just to label the
 * Continue button on a cold boot.
 */
export async function readRememberedGateInfo(displayName?: string): Promise<BootRememberedGateInfo | null> {
    try {
        const record = await getAnyRecord()
        if (!record) return null
        if (isRecordExpired(record)) {
            await deleteRecord(record.accountUUID)
            return null
        }
        const name = displayName?.trim()
        return {
            accountUUID: record.accountUUID,
            label: name && name !== record.accountUUID ? name : record.label,
            deviceId: record.deviceId,
            expiresAt: record.expiresAt,
        }
    } catch {
        return null
    }
}
