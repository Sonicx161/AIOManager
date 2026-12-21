import type { AddonDescriptor } from '@/types/addon'

// An empty hub list is not "the account has no addons": undefined keeps the
// stored-account fallback instead of wiping derived installed addons.
export function hubAddonsOrUndefined(addons: AddonDescriptor[] | null | undefined): AddonDescriptor[] | undefined {
    return Array.isArray(addons) && addons.length ? addons : undefined
}
