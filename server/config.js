import path from 'path'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'
import fs from 'fs'
import { env } from './lib/env.js'
import { teeLogStream } from './admin/log-ring.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'))

export const VERSION = pkg.build ? `${pkg.version} (Build ${pkg.build})` : pkg.version
// The release pipeline's build stamp (a commit short hash) when present; null in a plain checkout.
export const BUILD_ID = typeof pkg.build === 'string' && pkg.build ? pkg.build : null
// Validated + coerced by the schema in lib/env.js; invalid values exit the process at import time.
export const PORT = env.PORT
export const DATA_DIR = env.DATA_DIR
export const PROXY_CONCURRENCY_LIMIT = env.PROXY_CONCURRENCY_LIMIT
export const MAX_QUEUE_SIZE = 500
export const MAX_QUEUE_PER_KEY = 30
const numericEnv = (name, fallback) => {
    const value = Number(process.env[name])
    return Number.isFinite(value) && value >= 0 ? value : fallback
}
// Healthy origins are unspaced (the concurrency cap bounds load); 429/503/Retry-After engages
// a per-origin backoff, and PROXY_DOMAIN_THROTTLE_MS still requests a fixed spacing.
export const DOMAIN_THROTTLE_MS = numericEnv('PROXY_DOMAIN_THROTTLE_MS', 0)
export const ORIGIN_RATE_LIMIT_BACKOFF_MS = numericEnv('PROXY_RATE_LIMIT_BACKOFF_MS', 1000)
export const ORIGIN_RATE_LIMIT_MAX_BACKOFF_MS = numericEnv('PROXY_RATE_LIMIT_MAX_BACKOFF_MS', 60000)
export const IMAGE_PROXY_TIMEOUT_MS = env.IMAGE_PROXY_TIMEOUT_MS
// Posters never take more than 60% of the shared proxy queue.
export const IMAGE_PROXY_QUEUE_LIMIT = Math.min(env.IMAGE_PROXY_QUEUE_LIMIT, Math.floor(MAX_QUEUE_SIZE * 0.6))
export const IMAGE_PROXY_THROTTLE_MS = env.IMAGE_PROXY_THROTTLE_MS
export const IMAGE_CACHE_TTL_MS = env.IMAGE_CACHE_TTL_MS
export const IMAGE_CACHE_MAX_BYTES = env.IMAGE_CACHE_MAX_BYTES
export const IMAGE_CACHE_MAX_ITEM_BYTES = env.IMAGE_CACHE_MAX_ITEM_BYTES
export const CINEMETA_CACHE_MAX_ROWS = env.CINEMETA_CACHE_MAX_ROWS
export const DATASTORE_META_BATCH_MAX = env.DATASTORE_META_BATCH_MAX
export const DATASTORE_META_BATCH_CONCURRENCY = env.DATASTORE_META_BATCH_CONCURRENCY
export const DATASTORE_META_BATCH_ENTRY_TIMEOUT_MS = env.DATASTORE_META_BATCH_ENTRY_TIMEOUT_MS
export const AIOSTREAMS_USER_API_THROTTLE_MS = env.AIOSTREAMS_USER_API_THROTTLE_MS
// Body cap for the AIOStreams proxy write routes. The whole AIOStreams config
// object rides one request, so this is configurable headroom (Sol review:
// a hardcoded 1 MiB guess is a compatibility risk for imported configs).
export const AIOSTREAMS_PROXY_BODY_LIMIT = env.MAX_AIOSTREAMS_PAYLOAD_SIZE
export const STREMIO_API = 'https://api.strem.io/api'
// These three read process.env live on purpose: tests and ops tooling toggle
// them after import. lib/env.js still validates them at boot when present.
export const isUnifiedEnforcement = () => ['1', 'true', 'yes', 'on'].includes(String(process.env.UNIFIED_ENFORCEMENT || '').toLowerCase())
export const isRegistrationsClosed = () => ['1', 'true', 'yes', 'on'].includes(String(process.env.REGISTRATIONS_CLOSED || '').toLowerCase())
export const isReadOnlyReplica = () => ['1', 'true', 'yes', 'on'].includes(String(process.env.READ_ONLY_REPLICA || '').toLowerCase())
export const SECRET_FILE = path.join(DATA_DIR, 'server_secret.key')
export const distPath = path.join(__dirname, '../dist')
export const corsOrigins = env.CORS_ORIGINS

// pino-pretty costs ~30-70 ms of startup and ~3 MB RSS, so it is required only when pretty
// logging is actually on. createRequire keeps that lazy without a top-level await here.
const nodeRequire = createRequire(import.meta.url)
const buildPrettyStream = () => {
    const pinoPretty = nodeRequire('pino-pretty')
    const prettyStream = pinoPretty({
        colorize: true,
        translateTime: 'HH:MM:ss',
        ignore: 'pid,hostname,level,category',
        singleLine: true,
        messageFormat: (log, messageKey) => {
            const levelEmoji = log.level === 30 ? '🔵' : log.level === 40 ? '⚠️' : log.level >= 50 ? '❌' : '📝'
            const levelText = log.level === 30 ? 'INFO ' : log.level === 40 ? 'WARN ' : log.level >= 50 ? 'ERROR' : 'LOG  '
            const categoryMap = {
                'Database': '🗄️ DB   ',
                'Server': '💻 SRV  ',
                'Sync': '🔄 SYNC ',
                'MetaProxy': '🌐 PROXY',
                'Proxy': '🌐 PROXY',
                'Security': '🛡️ SEC  ',
                'Addon Health': '🩺 HLTH '
            }
            const category = categoryMap[log.category] || (log.category ? `📦 ${log.category.padEnd(6)}` : '🚀 MAIN ')

            return `${levelEmoji} ${levelText} | ${category} | ${log[messageKey]}`
        }
    })
    return {
        write: (chunk) => {
            if (typeof chunk === 'string' && chunk.includes('premature close')) return true
            return prettyStream.write(chunk)
        }
    }
}

// With the Dashboard on, lines are also offered to its redacted in-memory tail.
const dashboardLogs = ['1', 'true', 'yes', 'on'].includes(String(process.env.ADMIN_ENABLED || '').toLowerCase())
const plainStdout = { write: (chunk) => process.stdout.write(chunk) }
const logStream = env.LOG_PRETTY_PRINT
    ? (dashboardLogs ? teeLogStream(buildPrettyStream()) : buildPrettyStream())
    : (dashboardLogs ? teeLogStream(plainStdout) : null)

export const loggerConfig = logStream
    ? { level: env.LOG_LEVEL, stream: logStream }
    : { level: env.LOG_LEVEL }

export function ensureDataDirectory(fastify) {
    if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true })
        fastify.log.info({ category: 'Server' }, `Data directory not found, creating: ${DATA_DIR}`)
    }
}
