import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as nodeModule from 'node:module'

let srcRoot = ''
let stubs = {}
let withLoad = false
let withBareStubs = false

function configure(data) {
    srcRoot = data.srcRoot
    stubs = data.stubs
    withLoad = data.withLoad === true
    withBareStubs = data.withBareStubs === true
}

// Called by Node in the loader worker with the data passed to register().
export function initialize(data) {
    configure(data)
}

export function resolve(specifier, context, next) {
    let target = null
    if (specifier.startsWith('@/')) {
        target = new URL(specifier.slice(2), srcRoot).href
    } else if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        context.parentURL?.startsWith('file:')
    ) {
        target = new URL(specifier, context.parentURL).href
    }
    if (target) {
        if (!/\.(ts|tsx|js|mjs|json)$/.test(target)) {
            for (const ext of ['.ts', '.tsx', '/index.ts']) {
                if (existsSync(fileURLToPath(target + ext))) {
                    target = target + ext
                    break
                }
            }
        }
        const rel = target.startsWith(srcRoot)
            ? target.slice(srcRoot.length).replace(/\.(ts|tsx|js)$/, '')
            : null
        if (rel && stubs[rel] !== undefined) {
            return {
                url: 'data:text/javascript,' + encodeURIComponent(stubs[rel]),
                shortCircuit: true,
            }
        }
        return next(target, context)
    }
    if (withBareStubs && stubs[specifier] !== undefined) {
        return {
            url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]),
            shortCircuit: true,
        }
    }
    return next(specifier, context)
}

const TYPE_ONLY_FILES = new Set(['addon', 'account', 'cinemeta', 'provider', 'saved-addon'])

function transform(url, result) {
    if (!url.startsWith(srcRoot) || !/\.tsx?$/.test(url) || result.source == null) {
        return result
    }
    let source = String(result.source)
    source = source.replace(
        /import\s+\{([^}]*)\}\s+from\s+'((?:@\/|\.\.\/|\.\/)types\/([^'/]+))'/g,
        (match, names, spec, file) => {
            return TYPE_ONLY_FILES.has(file.replace(/\.(ts|tsx)$/, ''))
                ? "import type {" + names + "} from '" + spec + "'"
                : match
        },
    )
    source = source.replace(/import\.meta\.env/g, '({})')
    return { ...result, source }
}

export function load(url, context, next) {
    if (!withLoad) {
        return next(url, context)
    }
    // Worker hooks return promises. In-process hooks must return synchronously.
    const result = next(url, context)
    if (result && typeof result.then === 'function') {
        return result.then((resolved) => transform(url, resolved))
    }
    return transform(url, result)
}

// Each test file runs in its own process with its own stubs.
export function installAccountTestLoader(data) {
    configure(data)
    const registerHooks = nodeModule.registerHooks ?? nodeModule.default?.registerHooks
    if (registerHooks) {
        registerHooks({ resolve, load })
        return
    }
    const register = nodeModule.register ?? nodeModule.default?.register
    register(import.meta.url, import.meta.url, { data })
}
