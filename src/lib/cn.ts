import { type ClassValue, clsx } from 'clsx'
import { extendTailwindMerge } from 'tailwind-merge'

// Surface recipes paint bg, border and shadow as one unit.
// Only a later bg may replace a recipe; border/shadow tweaks keep the opaque fill.
const SURFACE_RECIPE_CONFLICTS = [
  'bg-color', 'bg-image',
  'border-w', 'border-w-x', 'border-w-y', 'border-w-s', 'border-w-e',
  'border-w-t', 'border-w-r', 'border-w-b', 'border-w-l', 'border-w-bs', 'border-w-be',
  'border-color', 'border-color-x', 'border-color-y', 'border-color-s', 'border-color-e',
  'border-color-t', 'border-color-r', 'border-color-b', 'border-color-l', 'border-color-bs', 'border-color-be',
  'shadow', 'shadow-color', 'inset-shadow', 'inset-shadow-color',
] as const

const twMerge = extendTailwindMerge<'surface'>({
  extend: {
    classGroups: {
      surface: ['surface-card', 'surface-dialog', 'surface-lit', 'surface-pill', 'surface-raised', 'surface-well'],
    },
    conflictingClassGroups: {
      surface: [...SURFACE_RECIPE_CONFLICTS],
      'bg-color': ['surface'],
      'bg-image': ['surface'],
    },
  },
})

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
