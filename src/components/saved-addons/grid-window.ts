export const GRID_COLUMNS = 3

export function rowCount(addonCount: number): number {
  return Math.ceil(addonCount / GRID_COLUMNS)
}

export function rowSlice<T>(addons: readonly T[], rowIndex: number): T[] {
  return addons.slice(rowIndex * GRID_COLUMNS, (rowIndex + 1) * GRID_COLUMNS)
}

export function rowKey(addons: readonly { id: string }[], rowIndex: number): string {
  return rowSlice(addons, rowIndex).map(addon => addon.id).join('|')
}

export function appendFocusedRow(indexes: number[], focusedRowIndex: number | null | undefined, rowTotal: number): number[] {
  if (focusedRowIndex == null || focusedRowIndex < 0 || focusedRowIndex >= rowTotal || indexes.includes(focusedRowIndex)) {
    return indexes
  }
  return [...indexes, focusedRowIndex]
}

export function showUnassignedGroup(unassignedCount: number): boolean {
  return unassignedCount > 0
}
