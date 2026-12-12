import { AddonDescriptor } from './addon'
import { SavedAddon } from './saved-addon'
import { Profile } from './profile'
import { FailoverRule } from '@/store/failoverStore'
import { Connection } from './connection'
import type { PictureRowState } from '@/lib/connection-pictures/types'

export type AccountStatus = 'active' | 'error' | 'expired'

export interface AccountProfile {
  id: string
  name: string
  addons: AddonDescriptor[]
  apRules?: FailoverRule[]
}

export interface Account {
  id: string
  name: string
  email?: string
  authKey: string // Encrypted, or '' for local-only accounts
  password?: string // Encrypted (optional)
  addons: AddonDescriptor[]
  lastSync: Date
  status: AccountStatus
  lastError?: string
  lastErrorAt?: number
  accentColor?: string
  emoji?: string
  avatar?: string
  note?: string
  hideLastWatched?: boolean
  hideAddonPreview?: boolean
  hidePlatformLogos?: boolean
  profiles?: AccountProfile[]
  activeProfileId?: string
  connections?: Connection[]
  primaryConnectionId?: string
  /** Connection-picture row state (option C amendment 2026-11-05): followsDefault + last written marker per row id. */
  connectionPictures?: Record<string, PictureRowState>
  /** Schema version of connectionPictures, serialized with the account blob (CP-R2-004). */
  connectionPicturesSchemaVersion?: number
  apiKey?: string
  createdAt?: number
  // Normalized transportUrl -> deletedAt(ms). Stops a deleted addon from being resurrected by
  // an inbound Stremio/cloud sync. See lib/addon-tombstones.ts.
  deletedAddons?: Record<string, number>
  /** Exact deletions learned from the shared list. Only these can be undone by a later shared install. */
  canonicalDeletions?: Record<string, number>
  /** Deletion versions explicitly overridden by a user reinstall. */
  restoredAddons?: Record<string, number>
  // Connection id -> removal version(ms). Stops a removed connection from being
  // resurrected by a stale copy merging in. See lib/connection-removals.ts.
  deletedConnections?: Record<string, number>
  /** Removal versions explicitly overridden by a re-add or a backup restore. */
  restoredConnections?: Record<string, number>
}

export interface AddonChangelogEntry {
  id: string
  accountId: string
  addonName: string
  addonId: string
  addonUrl?: string
  oldAddonUrl?: string
  newAddonUrl?: string
  addonLogo?: string
  action: 'installed' | 'updated' | 'removed' | 'replaced'
  timestamp: string
}


export interface SavedAddonExport extends Omit<SavedAddon, 'createdAt' | 'updatedAt' | 'lastUsed'> {
  createdAt: string
  updatedAt: string
  lastUsed?: string
}

export interface ProfileExport extends Omit<Profile, 'createdAt' | 'updatedAt'> {
  createdAt: string
  updatedAt: string
}


export interface FailoverRuleExport extends Omit<FailoverRule, 'lastCheck' | 'lastFailover'> {
  lastCheck?: string
  lastFailover?: string
}


