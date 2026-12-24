// Pure client identity for Play-menu and Now Playing icons: app aliases match
// the Client string first; DeviceName only refines the form factor.

import { remoteDeviceIconKind } from './remote-play.ts'

export type DeviceKind = 'tv' | 'phone' | 'tablet' | 'desktop' | 'browser' | 'console' | 'unknown'

export interface ClientIdentity {
    /** Stable icon key, e.g. `jellyfin-web` or `unknown`. */
    key: string
    /** Human label for the app. */
    label: string
    /** Form factor, from the app itself or the device-name fallback. */
    kind: DeviceKind
}

interface ClientHint {
    key: string
    label: string
    /** Lower-case substrings matched against the Client string only. */
    aliases: string[]
    /** Form factor inherent to the app; the device name can still refine it. */
    kind?: DeviceKind
}

// Official apps first, then third-party clients. Device-name words (android tv,
// roku, webos, tizen) are deliberately absent: they belong to the hardware, not
// the app, and would hijack Wholphin or Infuse running on that hardware.
const CLIENT_HINTS: ClientHint[] = [
    { key: 'jellyfin-androidtv', label: 'Jellyfin Android TV', aliases: ['jellyfin android tv'], kind: 'tv' },
    { key: 'jellyfin-android', label: 'Jellyfin Android', aliases: ['jellyfin android'], kind: 'phone' },
    { key: 'jellyfin-roku', label: 'Jellyfin Roku', aliases: ['jellyfin roku'], kind: 'tv' },
    { key: 'jellyfin-webos', label: 'Jellyfin WebOS', aliases: ['jellyfin webos'], kind: 'tv' },
    { key: 'jellyfin-tizen', label: 'Jellyfin Tizen', aliases: ['jellyfin tizen'], kind: 'tv' },
    // After WebOS/Tizen: their names contain "jellyfin web".
    { key: 'jellyfin-web', label: 'Jellyfin Web', aliases: ['jellyfin web'], kind: 'browser' },
    { key: 'jellyfin-media-player', label: 'Jellyfin Media Player', aliases: ['jellyfin media player', 'jellyfin media'], kind: 'desktop' },
    // Swiftfin ships on iPhone, iPad and tvOS: the device name decides the form factor.
    { key: 'swiftfin', label: 'Swiftfin', aliases: ['swiftfin'] },
    { key: 'odin', label: 'Odin', aliases: ['odin'] },
    { key: 'infuse', label: 'Infuse', aliases: ['infuse'] },
    { key: 'streamyfin', label: 'Streamyfin', aliases: ['streamyfin'], kind: 'phone' },
    { key: 'findroid', label: 'Findroid', aliases: ['findroid'], kind: 'phone' },
    { key: 'moonfin', label: 'Moonfin', aliases: ['moonfin'], kind: 'tv' },
    { key: 'wholphin', label: 'Wholphin', aliases: ['wholphin'], kind: 'tv' },
    { key: 'fladder', label: 'Fladder', aliases: ['fladder'], kind: 'browser' },
    { key: 'vidhub', label: 'VidHub', aliases: ['vidhub'], kind: 'phone' },
    { key: 'senplayer', label: 'Senplayer', aliases: ['senplayer'], kind: 'phone' },
    { key: 'kodi', label: 'Kodi', aliases: ['kodi'], kind: 'desktop' },
    { key: 'mpv-shim', label: 'MPV Shim', aliases: ['mpv shim', 'mpv-shim', 'mpv'], kind: 'desktop' },
    { key: 'aiostreams', label: 'AIOStreams', aliases: ['aiostreams'], kind: 'desktop' },
    { key: 'aiometadata', label: 'AIOMetadata', aliases: ['aiometadata'], kind: 'desktop' },
]

const KIND_BY_ICON: Record<ReturnType<typeof remoteDeviceIconKind>, DeviceKind> = {
    tv: 'tv',
    phone: 'phone',
    desktop: 'desktop',
    browser: 'browser',
}

function deviceKindFallback(text: string): DeviceKind {
    if (/(ipad|tablet)/.test(text)) return 'tablet'
    if (/(playstation|xbox|switch|console)/.test(text)) return 'console'
    return KIND_BY_ICON[remoteDeviceIconKind({ client: text, deviceName: '' })]
}

/** The device can correct an app's guess; an app hint still wins when the device says nothing. */
function refineKind(preferred: DeviceKind | undefined, device: DeviceKind): DeviceKind {
    if (device === 'tablet' || device === 'console') return device
    return preferred ?? device
}

/** Identify the app behind one /Sessions row; always returns a usable identity. */
export function identifyClient(device: { client?: string; deviceName?: string }): ClientIdentity {
    const client = (device.client ?? '').trim()
    const deviceName = (device.deviceName ?? '').trim()
    const text = `${client} ${deviceName}`.toLowerCase().replace(/\s+/g, ' ').trim()
    const app = client.toLowerCase().replace(/\s+/g, ' ').trim()
    for (const hint of CLIENT_HINTS) {
        if (hint.aliases.some(alias => app.includes(alias))) {
            return { key: hint.key, label: hint.label, kind: refineKind(hint.kind, deviceKindFallback(text)) }
        }
    }
    const label = client !== '' && client.toLowerCase() !== 'unknown'
        ? client
        : deviceName !== '' ? deviceName : 'Jellyfin device'
    return { key: 'unknown', label, kind: text === '' ? 'unknown' : deviceKindFallback(text) }
}
