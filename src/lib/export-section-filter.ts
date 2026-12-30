// Removes unselected sections from export data before serialization. Legacy
// aliases are normalized with their canonical keys so deselecting a section
// excludes every spelling of its data.
export function applySectionFilter(data: Record<string, unknown>, sections: Set<string>): void {
    if (!sections.has('accounts')) { delete data.accounts; delete data.deletedAccounts; delete data.restoredAccounts; delete data.manifests; delete data.apiKeys; delete data.portableConnectionCredentials; delete data.portableSecrets }
    if (!sections.has('watchHistory')) { delete data.watchEvents; delete data.watchSnapshot; delete data.deletedWatchEvents }
    if (!sections.has('library')) { delete data.addons; delete data.accountStates; delete data.profiles; delete data['stremio-manager:profiles']; delete data.deletedProfiles }
    if (!sections.has('vault')) { delete data.vault; delete data.vaultTombstones }
    if (!sections.has('failover')) { delete data.failover }
    if (!sections.has('settings')) { delete data.settings; delete data.customThemes; delete data.changelog; delete data.identity }
    if (!sections.has('notes')) { delete data.notes; delete data.notesTrash }
}
