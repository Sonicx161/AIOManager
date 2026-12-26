// Behavioral regression tests for remote capability derivation, on the
// session shapes captured from AIOMetadata/AIOStreams facades and a real
// Jellyfin Web client (see the #121 probes). Runs in the tracked server
// smoke suite: remote-play.ts is loaded with its types stripped.
import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(here, '..', '..')
const tsSource = fs.readFileSync(path.join(repoRoot, 'src/lib/jellyfin/remote-play.ts'), 'utf8')
const tsDir = fs.mkdtempSync(path.join(here, '.remote-play-ts-'))
const strippedPath = path.join(tsDir, 'remote-play.mjs')
fs.writeFileSync(strippedPath, stripTypeScriptTypes(tsSource, { mode: 'strip' }))
const {
    parseRemoteDevices,
    remoteActionAttemptable,
    remoteActionCapability,
    remoteActionExplanation,
    sortRemoteDevices,
    waitForRemoteStart,
} = await import(pathToFileURL(strippedPath).href)
after(() => fs.rmSync(tsDir, { recursive: true, force: true }))

const USER_ID = '7e7996fb-19d3-414f-bfd6-fadaecab1870'
const NOW = Date.parse('2026-12-26T20:23:00Z')

function row(overrides) {
    return {
        Id: 'session-1',
        Client: 'SynthClient',
        DeviceName: 'SynthDevice',
        DeviceId: 'dev-1',
        UserId: USER_ID,
        UserName: 'tester',
        SupportsRemoteControl: true,
        SupportsMediaControl: true,
        PlayableMediaTypes: ['Video'],
        SupportedCommands: [],
        NowPlayingItem: null,
        IsActive: true,
        ...overrides,
    }
}

function parseOne(input) {
    const read = parseRemoteDevices([input], USER_ID, { ownDeviceId: 'dev-controller', now: NOW })
    assert.equal(read.devices.length, 1, `expected one device, silent=${read.silentClients}`)
    return read.devices[0]
}

const JELLYFIN_WEB_COMMANDS = [
    'MoveUp', 'MoveDown', 'MoveLeft', 'MoveRight', 'PageUp', 'PageDown', 'PreviousLetter',
    'NextLetter', 'ToggleOsd', 'ToggleContextMenu', 'Select', 'Back', 'SendKey', 'SendString',
    'GoHome', 'GoToSettings', 'VolumeUp', 'VolumeDown', 'Mute', 'Unmute', 'ToggleMute',
    'SetVolume', 'SetAudioStreamIndex', 'SetSubtitleStreamIndex', 'DisplayContent',
    'GoToSearch', 'DisplayMessage', 'SetRepeatMode', 'SetShuffleQueue', 'ChannelUp',
    'ChannelDown', 'PlayMediaSource', 'PlayTrailers',
]

describe('remote capability derivation (captured shapes)', () => {
    it('empty command list with Video + media control is unknown for both actions, attemptable', () => {
        // AIOMetadata/AIOStreams registered-device shape from the meta probe.
        const device = parseOne(row({ Id: 's-empty', SupportedCommands: [] }))
        assert.equal(device.playCapability, 'unknown')
        assert.equal(device.openCapability, 'unknown')
        assert.equal(device.canPlay, true)
        assert.equal(device.canOpen, true)
        assert.match(remoteActionExplanation(device, 'play'), /unverified/i)
        assert.match(remoteActionExplanation(device, 'open'), /unverified/i)
    })

    it('never-posted capabilities (empty via Capabilities only) are likewise unknown', () => {
        const device = parseOne(row({
            Id: 's-nocaps',
            PlayableMediaTypes: undefined,
            SupportedCommands: undefined,
            Capabilities: { PlayableMediaTypes: ['Video'], SupportedCommands: [], SupportsMediaControl: true },
        }))
        assert.equal(device.playCapability, 'unknown')
        assert.equal(device.openCapability, 'unknown')
    })

    it('explicit remote-control off wins over literal Play/DisplayContent commands', () => {
        const device = parseOne(row({
            Id: 's-remoteoff',
            SupportsRemoteControl: false,
            SupportsMediaControl: false,
            SupportedCommands: ['Play', 'DisplayContent'],
        }))
        assert.equal(device.playCapability, 'unsupported')
        assert.equal(device.openCapability, 'unsupported')
        assert.equal(remoteActionAttemptable(device, 'play'), false)
        assert.equal(remoteActionAttemptable(device, 'open'), false)
        assert.match(remoteActionExplanation(device, 'play'), /Remote control is off/)
        // Still an online, visible device: presence is not eligibility.
        assert.equal(device.online, true)
    })

    it('explicit media-control off wins for Play even with a literal Play command', () => {
        const device = parseOne(row({
            Id: 's-mediaoff',
            SupportsMediaControl: false,
            SupportedCommands: ['Play', 'DisplayContent'],
        }))
        assert.equal(device.playCapability, 'unsupported')
        assert.equal(remoteActionAttemptable(device, 'play'), false)
        assert.match(remoteActionExplanation(device, 'play'), /Media control is off/)
        // DisplayContent is a remote command, not media control: Open stays supported.
        assert.equal(device.openCapability, 'supported')
    })

    it('DisplayContent-only list: Play supported via Jellyfin Web heuristic, Open supported', () => {
        const device = parseOne(row({ Id: 's-display', SupportedCommands: ['DisplayContent'] }))
        assert.equal(device.playCapability, 'supported')
        assert.equal(device.openCapability, 'supported')
    })

    it('Play-only non-empty list disables Open', () => {
        const device = parseOne(row({ Id: 's-playonly', SupportedCommands: ['Play'] }))
        assert.equal(device.playCapability, 'supported')
        assert.equal(device.openCapability, 'unsupported')
        assert.match(remoteActionExplanation(device, 'open'), /doesn't report opening/)
    })

    it('Jellyfin Web shape: many commands, no literal Play, still plays; DisplayContent allows Open', () => {
        assert.equal(JELLYFIN_WEB_COMMANDS.includes('Play'), false)
        assert.equal(JELLYFIN_WEB_COMMANDS.includes('DisplayContent'), true)
        const device = parseOne(row({
            Id: 's-web',
            Client: 'Jellyfin Web',
            DeviceName: 'Chrome',
            DeviceId: 'web-1',
            PlayableMediaTypes: ['Audio', 'Video'],
            SupportedCommands: JELLYFIN_WEB_COMMANDS,
            Capabilities: {
                PlayableMediaTypes: ['Audio', 'Video'],
                SupportedCommands: JELLYFIN_WEB_COMMANDS,
                SupportsMediaControl: true,
            },
        }))
        assert.equal(device.playCapability, 'supported')
        assert.equal(device.openCapability, 'supported')
        assert.equal(device.supportsMediaControl, true)
    })

    it('non-empty list, media control on, but no Video playable: Play unsupported', () => {
        const device = parseOne(row({
            Id: 's-novideo',
            PlayableMediaTypes: ['Audio'],
            SupportedCommands: ['DisplayContent'],
        }))
        assert.equal(device.playCapability, 'unsupported')
        assert.equal(device.openCapability, 'supported')
    })

    it('non-empty list without DisplayContent and without Play: Open unsupported', () => {
        const device = parseOne(row({ Id: 's-navonly', SupportedCommands: ['MoveUp', 'Select'] }))
        // Video + media control heuristic still supports Play.
        assert.equal(device.playCapability, 'supported')
        assert.equal(device.openCapability, 'unsupported')
    })

    it('empty list with no eligibility signal is unsupported, never broadened', () => {
        const device = parseOne(row({
            Id: 's-nosignal',
            PlayableMediaTypes: [],
            SupportsMediaControl: undefined,
            SupportedCommands: [],
        }))
        assert.equal(device.playCapability, 'unsupported')
        assert.equal(device.openCapability, 'unsupported')
    })

    it('empty list with Video but media control explicitly off is unsupported for both', () => {
        const device = parseOne(row({
            Id: 's-empty-mediaoff',
            SupportsMediaControl: false,
            SupportedCommands: [],
        }))
        assert.equal(device.playCapability, 'unsupported')
        assert.equal(device.openCapability, 'unsupported')
    })

    it('missing remote-control flag is unsupported (no broadening without explicit on)', () => {
        const device = parseOne(row({
            Id: 's-noremoteflag',
            SupportsRemoteControl: undefined,
            SupportedCommands: ['Play', 'DisplayContent'],
        }))
        assert.equal(device.playCapability, 'unsupported')
        assert.equal(device.openCapability, 'unsupported')
    })

    it('capability helpers agree with the parsed fields', () => {
        const device = parseOne(row({ Id: 's-helper', SupportedCommands: ['Play'] }))
        assert.equal(remoteActionCapability(device, 'play'), 'supported')
        assert.equal(remoteActionCapability(device, 'open'), 'unsupported')
        assert.equal(remoteActionAttemptable(device, 'play'), true)
        assert.equal(remoteActionAttemptable(device, 'open'), false)
    })

    it('sorts supported before unknown before unsupported regardless of name', () => {
        const mk = (input) => parseOne(input)
        const supported = mk(row({ Id: 's-s', DeviceName: 'Zebra', SupportedCommands: ['Play'] }))
        const unknown = mk(row({ Id: 's-u', DeviceName: 'Middle', SupportedCommands: [] }))
        const unsupported = mk(row({ Id: 's-x', DeviceName: 'Alpha', SupportsRemoteControl: false, SupportedCommands: ['Play'] }))
        const sorted = sortRemoteDevices([unsupported, unknown, supported])
        assert.deepEqual(sorted.map(d => d.sessionId), ['s-s', 's-u', 's-x'])
    })
})

describe('identity and session safety preserved', () => {
    it('drops rows of another user and never counts them as silent clients', () => {
        const read = parseRemoteDevices(
            [row({ Id: 's-other', UserId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', Client: 'Unknown' })],
            USER_ID,
            // Unscoped listing: ownership must match the user exactly.
            { ownDeviceId: 'dev-controller', now: NOW, scoped: false },
        )
        assert.equal(read.devices.length, 0)
        assert.equal(read.silentClients, 0)
    })

    it('drops this client\'s own session by client name and by device id', () => {
        const read = parseRemoteDevices(
            [
                row({ Id: 's-own-client', Client: 'AIOManager', DeviceId: 'dev-other' }),
                row({ Id: 's-own-device', Client: 'SynthClient', DeviceId: 'dev-controller' }),
            ],
            USER_ID,
            { ownDeviceId: 'dev-controller', now: NOW },
        )
        assert.equal(read.devices.length, 0)
    })

    it('an online unsupported device stays in the read (visible with explanation upstream)', () => {
        const read = parseRemoteDevices(
            [row({ Id: 's-visible-off', SupportsRemoteControl: false, SupportedCommands: ['Play'] })],
            USER_ID,
            { ownDeviceId: 'dev-controller', now: NOW },
        )
        assert.equal(read.devices.length, 1)
        assert.equal(read.devices[0].online, true)
        assert.equal(read.devices[0].playCapability, 'unsupported')
    })
})

describe('waitForRemoteStart', () => {
    const expected = { itemId: 'f747119909a0ecf45dd958fc2e0a810e', itemType: 'Movie' }
    const fast = { timeoutMs: 60, intervalMs: 5, initialDelayMs: 0 }

    it('confirms when the session reports the sent item', async () => {
        const controller = new AbortController()
        let calls = 0
        const started = await waitForRemoteStart(async () => {
            calls++
            return calls < 2 ? null : { Id: expected.itemId }
        }, expected, controller.signal, fast)
        assert.equal(started, true)
        assert.ok(calls >= 2)
    })

    it('confirms a series PlayNow from the episode SeriesId', async () => {
        const controller = new AbortController()
        const started = await waitForRemoteStart(
            async () => ({ Id: 'episode-1', SeriesId: 'series-9' }),
            { itemId: 'series-9', itemType: 'Series' },
            controller.signal,
            fast,
        )
        assert.equal(started, true)
    })

    it('times out unconfirmed (false) when the item never reports', async () => {
        const controller = new AbortController()
        const started = await waitForRemoteStart(async () => null, expected, controller.signal, fast)
        assert.equal(started, false)
    })

    it('propagates a poll failure so callers can render the same neutral unconfirmed copy', async () => {
        const controller = new AbortController()
        await assert.rejects(
            waitForRemoteStart(async () => { throw new Error('network down') }, expected, controller.signal, fast),
            /network down/,
        )
    })

    it('returns false promptly when aborted', async () => {
        const controller = new AbortController()
        controller.abort()
        const started = await waitForRemoteStart(async () => ({ Id: expected.itemId }), expected, controller.signal, fast)
        assert.equal(started, false)
    })
})
