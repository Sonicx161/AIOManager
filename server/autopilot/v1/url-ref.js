import { createHash } from 'node:crypto'
import { normalizeAddonUrl } from '../../utils/addon-url.js'

// Stable stand-in for an addon, check or webhook URL in logs and traces.
export const urlRef = (url, prefix = 'ad') => `${prefix}_${createHash('sha256').update(normalizeAddonUrl(url)).digest('hex').slice(0, 16)}`

// Error text can quote a URL (a transport message, a JSON parse snippet); logs keep the text minus URLs.
// The regex lives in the pure shared failover-decision.js so the client
// Rehearse preview scrubs identically without pulling node:crypto into the bundle.
export { scrubUrls } from './failover-decision.js'
