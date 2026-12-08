import { applyAccountStateErrorMapping } from '../admin/account-state.js'

export const GENERIC_SERVER_ERROR = 'Internal Server Error'


const isMarkedPublicError = (error) => error?.isPublicError === true

export function publicErrorMessage(error) {
    const explicit = error?.statusCode ?? error?.status
    const status = Number(explicit) || 500
    // 4xx contracts (validation, auth, deliberate rejections) keep their text.
    if (status < 500) return error?.message || 'Request failed'
    // 5xx text reaches the client only through the explicit marker above;
    // every other 5xx, status or not, is masked. The full error still goes
    // to the server log.
    if (isMarkedPublicError(error)) return error?.message || GENERIC_SERVER_ERROR
    return GENERIC_SERVER_ERROR
}

export function serverErrorHandler(error, request, reply) {
    const stateBody = applyAccountStateErrorMapping(error, reply)
    if (stateBody) {
        reply.header('Cache-Control', 'no-store')
        return stateBody
    }
    const status = error.statusCode || error.status || 500
    // A client killing its own connection (tab close, navigation, an extension aborting
    // in-flight requests) surfaces here as stream teardown, not a server fault.
    const clientAborted = error.code === 'FST_ERR_REQUEST_ABORTED'
        || error.code === 'ERR_STREAM_PREMATURE_CLOSE'
        || request.raw.socket?.destroyed === true
    if (clientAborted) {
        request.log.info(`Client aborted ${request.method}:${request.routeOptions?.url || request.url.split('?')[0]}`)
    } else if (status >= 500) {
        request.log.error({ err: error }, `Unhandled error on ${request.method}:${request.routeOptions?.url || request.url.split('?')[0]}`)
    }
    if (status >= 400) reply.header('Cache-Control', 'no-store')
    reply.status(status >= 400 && status < 600 ? status : 500)
    return { error: publicErrorMessage(error) }
}

