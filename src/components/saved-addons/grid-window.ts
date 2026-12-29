export const GRID_COLUMNS = 3

export function rowCount(addonCount: number, columns: number = GRID_COLUMNS): number {
  const safeColumns = columns > 0 ? columns : GRID_COLUMNS
  return Math.ceil(addonCount / safeColumns)
}

export function rowSlice<T>(addons: readonly T[], rowIndex: number, columns: number = GRID_COLUMNS): T[] {
  const safeColumns = columns > 0 ? columns : GRID_COLUMNS
  return addons.slice(rowIndex * safeColumns, (rowIndex + 1) * safeColumns)
}

export function rowKey(addons: readonly { id: string }[], rowIndex: number, columns: number = GRID_COLUMNS): string {
  return rowSlice(addons, rowIndex, columns).map(addon => addon.id).join('|')
}

export function gridColumnCount(viewportWidth: number): number {
  if (viewportWidth >= 1024) return 3
  if (viewportWidth >= 768) return 2
  return 1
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
