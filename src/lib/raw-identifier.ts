// Titles that are really raw provider ids, not names. The kitsu forms differ by
// caller: activity rows may carry episode/part suffixes, recommendation titles do not.
const RAW_PROVIDER_ID = 'tt\\d{7,}|mv:\\d+|show:\\d+|tmdb:\\d+|mal:\\d+|anilist:\\d+|anidb:\\d+|tvdb:\\d+'

export const RAW_IDENTIFIER_NAME_RE = new RegExp(`^(?:${RAW_PROVIDER_ID}|kitsu:\\d+(?::\\d+){0,2})$`, 'i')
export const BAD_NAME_RE = new RegExp(`^(?:${RAW_PROVIDER_ID}|kitsu:\\d+)$`, 'i')
