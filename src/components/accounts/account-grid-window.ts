// Pure row-model helpers for the Accounts card grid windowing. The grid itself
// layers @tanstack/react-virtual on top of this model.

/** Tailwind breakpoints used by the accounts grid (1 / 2 / 3 columns). */
export const ACCOUNT_GRID_BREAKPOINTS: ReadonlyArray<{ minWidth: number; columns: number }> = [
    { minWidth: 1024, columns: 3 },
    { minWidth: 768, columns: 2 },
]

/** Only a full multi-column desktop grid is windowed; smaller layouts keep the plain grid. */
export const ACCOUNT_GRID_WINDOW_MIN = 24

export function accountGridColumns(width: number): number {
    for (const breakpoint of ACCOUNT_GRID_BREAKPOINTS) {
        if (width >= breakpoint.minWidth) return breakpoint.columns
    }
    return 1
}

export function accountRowCount(accountCount: number, columns: number): number {
    return Math.ceil(accountCount / Math.max(1, columns))
}

export function accountRowSlice<T>(accounts: readonly T[], rowIndex: number, columns: number): T[] {
    const width = Math.max(1, columns)
    return accounts.slice(rowIndex * width, (rowIndex + 1) * width)
}

/** Stable virtual row identity: the account ids mounted in that row. */
export function accountRowKey(accounts: readonly { id: string }[], rowIndex: number, columns: number): string {
    return accountRowSlice(accounts, rowIndex, columns).map(account => account.id).join('|')
}

/** Keep the focused row in the mounted range so focus never unmounts under the user.
 *  Inserted in DOM order so Tab and screen-reader order never jump backwards. */
export function appendFocusedRow(indexes: number[], focusedRowIndex: number | null | undefined, rowTotal: number): number[] {
    if (focusedRowIndex == null || focusedRowIndex < 0 || focusedRowIndex >= rowTotal || indexes.includes(focusedRowIndex)) {
        return indexes
    }
    return [...indexes, focusedRowIndex].sort((a, b) => a - b)
}

/** Row of the focused account in the current filtered order, or -1 once it is gone. */
export function focusedRowIndex(accounts: readonly { id: string }[], focusedAccountId: string | null | undefined, columns: number): number {
    if (!focusedAccountId) return -1
    const index = accounts.findIndex(account => account.id === focusedAccountId)
    return index < 0 ? -1 : Math.floor(index / Math.max(1, columns))
}

/** Window only the desktop grid with enough accounts to be worth it. */
export function shouldWindowAccountGrid(view: 'grid' | 'list', accountCount: number, columns: number): boolean {
    return view === 'grid' && columns >= 3 && accountCount > ACCOUNT_GRID_WINDOW_MIN
}
