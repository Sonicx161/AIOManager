import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react'
import { Check, ChevronDown, Search, User } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { groupNuvioAvatars, nuvioAvatarInitial, nuvioAvatarLabel, nuvioAvatarUrl } from '@/lib/nuvio-avatars'
import type { NuvioAvatar } from '@/lib/nuvio-avatars'
import { nuvioAvatarLetterColor } from '@/lib/nuvio-avatar-color'

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i
const ARROW_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']

function prefersCoarsePointer(): boolean {
    return typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(pointer: coarse)').matches
}

export function NuvioAvatarImage({ avatar, baseUrl, className, fallback, style, alt = '', loading = 'lazy' }: {
    avatar?: NuvioAvatar | null
    baseUrl?: string | null
    className?: string
    fallback?: ReactNode
    style?: CSSProperties
    alt?: string
    loading?: 'lazy' | 'eager'
}) {
    const url = nuvioAvatarUrl(avatar, baseUrl)
    const [failed, setFailed] = useState(false)
    // A new URL deserves a new attempt: the old failure must not hide a
    // different avatar rendered by the same mounted element.
    useEffect(() => { setFailed(false) }, [url])
    const background = style?.backgroundColor || avatar?.bgColor
    const letterColor = background && HEX_COLOR.test(background) ? nuvioAvatarLetterColor(background) : undefined
    return (
        <span
            aria-hidden={alt ? undefined : true}
            className={cn(
                'relative flex shrink-0 items-center justify-center overflow-hidden text-[10px] font-bold',
                !background && 'bg-muted/60 text-muted-foreground',
                className,
            )}
            style={{ ...style, ...(background ? { backgroundColor: background } : {}) }}
        >
            {url && !failed ? (
                <img
                    src={url}
                    alt={alt}
                    loading={loading}
                    decoding="async"
                    draggable={false}
                    onError={() => setFailed(true)}
                    className="h-full w-full object-cover"
                />
            ) : (
                fallback ?? <span style={{ textShadow: '0 1px 1px rgba(0,0,0,0.55)', ...(letterColor ? { color: letterColor } : {}) }}>{avatar ? nuvioAvatarInitial(avatar) : '?'}</span>
            )}
        </span>
    )
}

export interface NuvioAvatarPickerProps {
    avatars: readonly NuvioAvatar[]
    value: string
    onChange: (avatarId: string) => void
    baseUrl?: string | null
    disabled?: boolean
    ariaLabel?: string
    size?: 'sm' | 'default'
    className?: string
    placeholder?: string
}

// Searchable, category-grouped grid of Nuvio's own avatar images. The roster
// passes in the catalog it already read; only the image bytes load lazily.
export function NuvioAvatarPicker({
    avatars,
    value,
    onChange,
    baseUrl,
    disabled = false,
    ariaLabel = 'Profile avatar',
    size = 'default',
    className,
    placeholder = 'Avatar',
}: NuvioAvatarPickerProps) {
    const [open, setOpen] = useState(false)
    const [search, setSearch] = useState('')
    const listRef = useRef<HTMLDivElement>(null)
    const selected = useMemo(() => avatars.find(a => a.id === value), [avatars, value])
    const groups = useMemo(() => groupNuvioAvatars(avatars, search), [avatars, search])
    // Flat option order is the Default row followed by every grouped avatar.
    const optionIndex = useMemo(() => {
        const index = new Map<string, number>()
        let next = 1
        for (const group of groups) for (const avatar of group.avatars) index.set(avatar.id, next++)
        return index
    }, [groups])
    const selectedIndex = value === '' ? 0 : (optionIndex.get(value) ?? -1)
    // Roving tabindex: the checked option, or the first option when none is.
    const rovingIndex = selectedIndex >= 0 ? selectedIndex : 0
    const height = size === 'sm' ? 'h-11 sm:h-7' : 'h-11 sm:h-8'
    const summary = selected ? nuvioAvatarLabel(selected) : value ? 'Current avatar unavailable' : placeholder

    const choose = (avatarId: string) => {
        onChange(avatarId)
        setOpen(false)
        setSearch('')
    }

    // Arrow keys move focus between visible options without selecting: a
    // selection closes the popover, so only Space/Enter activate an option.
    const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (!ARROW_KEYS.includes(event.key)) return
        const options = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]:not([disabled])') ?? [])]
        if (options.length === 0) return
        event.preventDefault()
        const current = options.indexOf(document.activeElement as HTMLButtonElement)
        let next = 0
        if (event.key === 'End') next = options.length - 1
        else if (event.key !== 'Home' && current >= 0) {
            const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1
            next = (current + step + options.length) % options.length
        }
        options[next]?.focus()
    }

    return (
        <Popover open={open} onOpenChange={next => { setOpen(next); if (!next) setSearch('') }}>
            <PopoverTrigger asChild>
                <button
                    type="button"
                    disabled={disabled}
                    aria-label={`${ariaLabel}: ${selected ? nuvioAvatarLabel(selected) : value ? 'Current avatar unavailable' : 'No avatar'}`}
                    aria-haspopup="dialog"
                    aria-expanded={open}
                    data-nuvio="avatar-picker-trigger"
                    className={cn(
                        'inline-flex min-w-0 items-center gap-1.5 rounded-lg border border-border/50 bg-muted/30 px-1.5 text-xs text-foreground shadow-sm transition-colors',
                        'hover:border-border/80 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        'disabled:pointer-events-none disabled:opacity-50',
                        height,
                        className,
                    )}
                >
                    {selected ? (
                        <NuvioAvatarImage avatar={selected} baseUrl={baseUrl} loading="eager" className="h-5 w-5 rounded-md" />
                    ) : (
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-muted/60 text-muted-foreground">
                            <User className="h-3 w-3" />
                        </span>
                    )}
                    <span className="min-w-0 flex-1 truncate text-left">{summary}</span>
                    <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                </button>
            </PopoverTrigger>
            <PopoverContent
                align="start"
                data-nuvio="avatar-picker"
                className="w-72 max-w-[calc(100vw-1.5rem)] overflow-hidden p-0"
                // Touch keyboards must not pop up and shove the dialog around
                // just because the picker opened; the search field stays tappable.
                onOpenAutoFocus={event => { if (prefersCoarsePointer()) event.preventDefault() }}
                // Escape belongs to the picker while it is open: it must never
                // reach the roster's inline-edit handler and cancel the name edit.
                onEscapeKeyDown={event => event.stopPropagation()}
            >
                <div className="border-b border-border/40 bg-muted/20 p-2">
                    <div className="relative">
                        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                        <Input
                            value={search}
                            onChange={event => setSearch(event.target.value)}
                            placeholder="Search avatars..."
                            aria-label="Search avatars"
                            className="h-11 rounded-lg border-border/40 bg-background/60 pl-8 text-xs focus-visible:ring-1 focus-visible:ring-ring sm:h-8"
                        />
                    </div>
                </div>
                <div ref={listRef} role="radiogroup" aria-label="Avatars" onKeyDown={onListKeyDown} className="max-h-64 overflow-y-auto p-2">
                    <button
                        type="button"
                        role="radio"
                        aria-checked={value === ''}
                        tabIndex={rovingIndex === 0 ? 0 : -1}
                        onClick={() => choose('')}
                        className={cn(
                            'mb-2 flex min-h-11 w-full items-center gap-2 rounded-lg border border-transparent px-1.5 py-1 text-left text-xs transition-colors sm:min-h-9',
                            'hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                            value === '' && 'border-border/60 bg-muted/40',
                        )}
                    >
                        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-muted/60 text-muted-foreground">
                            <User className="h-3.5 w-3.5" />
                        </span>
                        <span className="flex-1 truncate">Default (no avatar)</span>
                        {value === '' && <Check className="h-3.5 w-3.5 shrink-0 text-foreground/70" />}
                    </button>
                    {groups.map(group => (
                        <div key={group.category} className="mb-3 last:mb-0" role="group" aria-label={group.category}>
                            <h4 className="mb-1.5 px-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground/70">{group.category}</h4>
                            <div className="grid grid-cols-5 gap-1.5">
                                {group.avatars.map(avatar => {
                                    const active = value === avatar.id
                                    const index = optionIndex.get(avatar.id) ?? -1
                                    return (
                                        <Tooltip key={avatar.id} content={nuvioAvatarLabel(avatar)}>
                                            <TooltipTrigger asChild>
                                                <button
                                                    type="button"
                                                    role="radio"
                                                    aria-checked={active}
                                                    aria-label={nuvioAvatarLabel(avatar)}
                                                    tabIndex={rovingIndex === index ? 0 : -1}
                                                    onClick={() => choose(avatar.id)}
                                                    className={cn(
                                                        'relative flex h-11 w-11 items-center justify-center rounded-lg transition-transform duration-150 hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-9 sm:w-9',
                                                        active && 'ring-2 ring-ring',
                                                    )}
                                                >
                                                    <NuvioAvatarImage avatar={avatar} baseUrl={baseUrl} className="h-full w-full rounded-lg" />
                                                    {active && (
                                                        <span style={{ right: -4, top: -4 }} className="absolute flex h-3.5 w-3.5 items-center justify-center rounded-full bg-foreground text-background shadow">
                                                            <Check className="h-2.5 w-2.5" />
                                                        </span>
                                                    )}
                                                </button>
                                            </TooltipTrigger>
                                        </Tooltip>
                                    )
                                })}
                            </div>
                        </div>
                    ))}
                    {groups.length === 0 && (
                        <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                            {search.trim() ? `No avatars match “${search.trim()}”.` : 'No avatars available'}
                        </p>
                    )}
                </div>
            </PopoverContent>
        </Popover>
    )
}
