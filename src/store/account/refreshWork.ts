export interface RefreshWorkInput {
    hasPlatformConnection: boolean
    deletedAddons?: Record<string, unknown> | null
}

export function needsAddonRefresh({ hasPlatformConnection, deletedAddons }: RefreshWorkInput): boolean {
    return hasPlatformConnection || Object.keys(deletedAddons ?? {}).length > 0
}
