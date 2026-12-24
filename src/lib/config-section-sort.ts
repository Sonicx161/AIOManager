export interface ConfigSectionLike {
  key: string
  label: string
  category: string
}

/** Category order first, then known sections ahead of unknown, then label. */
export function sortConfigSections<T extends ConfigSectionLike>(
  sections: T[],
  categoryOrder: readonly string[],
  knownSections: Record<string, unknown>,
): T[] {
  sections.sort((a, b) => {
    const ai = categoryOrder.indexOf(a.category)
    const bi = categoryOrder.indexOf(b.category)
    if (ai !== bi) return ai - bi
    if (a.category === 'section' && b.category === 'section') {
      const aKnown = Object.hasOwn(knownSections, a.key) ? 0 : 1
      const bKnown = Object.hasOwn(knownSections, b.key) ? 0 : 1
      if (aKnown !== bKnown) return aKnown - bKnown
    }
    return a.label.localeCompare(b.label)
  })
  return sections
}
