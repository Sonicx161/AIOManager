export const PALETTE_CATEGORY_ORDER = [
    'Actions',
    'Navigation',
    'Settings',
    'Accounts',
    'Addons',
    'Notes',
    'Vault',
    'Saved Addons',
    'Quick Actions',
    'Bulk Operations',
] as const

export type PaletteActionId = 'sync-now' | 'deploy-addon' | 'open-account' | 'check-vault' | 'clear-notifications' | 'new-note' | 'export-backup' | 'copy-auth-link'

interface PaletteActionSpec {
    id: PaletteActionId
    label: string
    sublabel: string
    hint: string[]
    aliases: string[]
    /** Disabled actions stay listed but never run. */
    disabled?: boolean
}

interface PaletteActionContext {
    signedIn: boolean
    syncing: boolean
    accountCount: number
    savedAddonCount: number
    vaultKeyCount: number
    notificationCount: number
    hasAuthAccount?: boolean
}

const SHORTCUT_KEYS: Record<PaletteActionId, string> = {
    'sync-now': 'S',
    'deploy-addon': 'D',
    'open-account': 'O',
    'check-vault': 'V',
    'clear-notifications': 'N',
    'new-note': 'T',
    'export-backup': 'E',
    'copy-auth-link': 'C',
}

const hintFor = (id: PaletteActionId) => ['Alt', SHORTCUT_KEYS[id]]

export function buildPaletteActions(ctx: PaletteActionContext): PaletteActionSpec[] {
    const specs: PaletteActionSpec[] = [
        {
            id: 'sync-now',
            label: 'Sync now',
            sublabel: !ctx.signedIn ? 'Sign in to sync' : ctx.syncing ? 'Sync in progress' : 'Push pending account changes and your workspace',
            hint: hintFor('sync-now'),
            aliases: ['sync', 'refresh', 'push', 'cloud sync'],
            disabled: !ctx.signedIn || ctx.syncing,
        },
    ]
    if (ctx.savedAddonCount > 0 && ctx.accountCount > 0) {
        specs.push({
            id: 'deploy-addon',
            label: 'Deploy addon to…',
            sublabel: 'Pick a saved addon, then choose accounts and confirm',
            hint: hintFor('deploy-addon'),
            aliases: ['deploy', 'install', 'push addon', 'add addon'],
        })
    }
    if (ctx.accountCount > 0) {
        specs.push({
            id: 'open-account',
            label: 'Open account…',
            sublabel: 'Jump to an account by name',
            hint: hintFor('open-account'),
            aliases: ['account', 'go to account', 'switch account'],
        })
    }
    if (ctx.vaultKeyCount > 0) {
        specs.push({
            id: 'check-vault',
            label: 'Check vault keys',
            sublabel: 'Re-run the health check on your vault keys',
            hint: hintFor('check-vault'),
            aliases: ['vault', 'keys', 'health', 'expiry'],
        })
    }
    specs.push({
        id: 'new-note',
        label: 'New note',
        sublabel: 'Create a note and open it',
        hint: hintFor('new-note'),
        aliases: ['note', 'create note', 'new note', 'write'],
    })
    if (ctx.accountCount > 0 || ctx.savedAddonCount > 0) {
        specs.push({
            id: 'export-backup',
            label: 'Export backup',
            sublabel: 'Download a backup of your current data',
            hint: hintFor('export-backup'),
            aliases: ['backup', 'export', 'download backup', 'save backup'],
        })
    }
    if (ctx.hasAuthAccount) {
        specs.push({
            id: 'copy-auth-link',
            label: 'Copy Stremio auth key…',
            sublabel: 'Pick an account with a Stremio auth key and copy it',
            hint: hintFor('copy-auth-link'),
            aliases: ['auth', 'auth key', 'copy auth', 'stremio auth key', 'credential link'],
        })
    }
    if (ctx.notificationCount > 0) {
        specs.push({
            id: 'clear-notifications',
            label: 'Clear notifications',
            sublabel: `Empty the inbox (${ctx.notificationCount})`,
            hint: hintFor('clear-notifications'),
            aliases: ['notifications', 'inbox', 'dismiss', 'clear'],
        })
    }
    return specs
}

interface ShortcutEventLike {
    altKey: boolean
    ctrlKey: boolean
    metaKey: boolean
    shiftKey: boolean
    code: string
}

export function resolvePaletteShortcut(event: ShortcutEventLike, specs: readonly PaletteActionSpec[]): PaletteActionSpec | null {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null
    return specs.find(spec => event.code === `Key${SHORTCUT_KEYS[spec.id]}`) ?? null
}
