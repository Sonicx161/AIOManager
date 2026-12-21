// Shared fragments for the built-in theme skins. They are concatenated into
// each skin's generated CSS, so every string here must stay byte-identical.

export const parts = (...names: string[]) => `:is(${names.map(name => `[data-theme-part="${name}"]`).join(', ')}):where(:not([data-theme-inset]))`
export const SURFACES = parts('card', 'addon-card', 'panel', 'toolbar', 'app-nav', 'mobile-nav', 'mobile-status', 'app-footer', 'footer-nav', 'header-status', 'tabs-list', 'dialog', 'menu', 'popover', 'select-content', 'tooltip', 'toast')
// Status panels keep their semantic fill while receiving the skin's frame.
export const PAINTED_SURFACES = `${SURFACES}:not([data-theme-tone])`
// Phone chrome parts (tab bar items, status strip pills) read as one band, so skins leave them unboxed.
const EXCLUDE_PHONE_CHROME = ':where(:not([data-theme-part="mobile-nav"] [data-theme-part="nav-item"], [data-theme-part="mobile-status"] [data-theme-part="button"]))'
export const ACTIONS = parts('button', 'nav-item', 'tab', 'select-trigger', 'sync-status', 'autopilot-status') + EXCLUDE_PHONE_CHROME
export const FIELDS = parts('input', 'textarea', 'field')
export const ITEMS = parts('menu-item', 'select-item')
export const IMAGE_PARTS = parts('account-avatar', 'account-accent', 'image-tile')
export const TOGGLES = `${parts('checkbox', 'switch', 'switch-thumb', 'progress', 'progress-indicator', 'scroll-thumb', 'avatar', 'avatar-fallback', 'skeleton')}, ${IMAGE_PARTS}`
export const STATE_DETAILS = `
/* Opaque theme chrome does not need to keep blurring animated scenery.
   Glass themes can opt their navigation back into a small blur explicitly. */
[data-theme-part="app-header"] { -webkit-backdrop-filter: none; backdrop-filter: none; }
[data-theme-part="app-nav"] { -webkit-backdrop-filter: var(--theme-nav-backdrop, none); backdrop-filter: var(--theme-nav-backdrop, none); }
/* Account artwork keeps its colors and inherits the skin's silhouette. */
[data-theme-part="account-avatar"] { --theme-avatar-filter: none; }
[data-theme-part="account-avatar"] :is([data-theme-part="account-avatar-surface"], [data-theme-part="account-avatar-image"]) {
  border-radius: inherit;
}
/* A connected status strip has one frame; its cells share dividers. */
[data-theme-part="header-status"] [data-theme-segment] {
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}
[data-theme-part="header-status"] [data-theme-segment]:not([data-theme-segment="vault"]) {
  border-inline-start: 1px solid hsl(var(--border));
}
[data-theme-part="header-status"] > div:first-child { border-radius: inherit; }
[data-theme-part="header-status"] [data-theme-segment="vault"] {
  border-start-start-radius: inherit;
  border-end-start-radius: inherit;
}
[data-theme-part="header-status"] [data-theme-segment="sync"] {
  border-start-end-radius: inherit;
  border-end-end-radius: inherit;
}
[data-theme-part="header-status"] button[data-theme-segment]:is(:hover, [data-state="open"]) {
  background-color: hsl(var(--muted) / .55);
}
/* A pressed strip cell keeps the transparent strip fill, so it shows state with the accent. */
[data-theme-part="header-status"] button[data-theme-segment][aria-pressed="true"] {
  color: hsl(var(--primary));
}
[data-theme-part="header-status"] button[data-theme-segment]:focus-visible {
  outline: 2px solid hsl(var(--ring));
  outline-offset: -3px;
}
/* Native preference controls use the same accent as shared controls. */
:is(input[data-theme-part="checkbox"], input[data-theme-part="slider"]) { accent-color: hsl(var(--primary)); }
/* Keep selection visible when the skin replaces a card's border and shadow. */
:is([data-theme-part="card"], [data-theme-part="addon-card"], [data-theme-part="panel"])[data-selected="true"] {
  outline: 2px solid hsl(var(--ring));
  outline-offset: 2px;
}
/* Let the selected control paint its own highlight without an inner pill covering it. */
[data-theme-part="tab-indicator"] { border-radius: inherit; background: transparent; box-shadow: none; }
:is([data-theme-part="nav-item"], [data-theme-part="tab"])[data-state="active"] [data-theme-part="badge"] { background-color: transparent; color: inherit; }
`
// The same rules without explanatory comments, for skins that use them bare.
export const STATE_DETAILS_BARE = `
[data-theme-part="app-header"] { -webkit-backdrop-filter: none; backdrop-filter: none; }
[data-theme-part="app-nav"] { -webkit-backdrop-filter: var(--theme-nav-backdrop, none); backdrop-filter: var(--theme-nav-backdrop, none); }
[data-theme-part="account-avatar"] { --theme-avatar-filter: none; }
[data-theme-part="account-avatar"] :is([data-theme-part="account-avatar-surface"], [data-theme-part="account-avatar-image"]) {
  border-radius: inherit;
}
[data-theme-part="header-status"] [data-theme-segment] {
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}
[data-theme-part="header-status"] [data-theme-segment]:not([data-theme-segment="vault"]) {
  border-inline-start: 1px solid hsl(var(--border));
}
[data-theme-part="header-status"] > div:first-child { border-radius: inherit; }
[data-theme-part="header-status"] [data-theme-segment="vault"] {
  border-start-start-radius: inherit;
  border-end-start-radius: inherit;
}
[data-theme-part="header-status"] [data-theme-segment="sync"] {
  border-start-end-radius: inherit;
  border-end-end-radius: inherit;
}
[data-theme-part="header-status"] button[data-theme-segment]:is(:hover, [data-state="open"]) {
  background-color: hsl(var(--muted) / .55);
}
/* A pressed strip cell keeps the transparent strip fill, so it shows state with the accent. */
[data-theme-part="header-status"] button[data-theme-segment][aria-pressed="true"] {
  color: hsl(var(--primary));
}
[data-theme-part="header-status"] button[data-theme-segment]:focus-visible {
  outline: 2px solid hsl(var(--ring));
  outline-offset: -3px;
}
:is(input[data-theme-part="checkbox"], input[data-theme-part="slider"]) { accent-color: hsl(var(--primary)); }
:is([data-theme-part="card"], [data-theme-part="addon-card"], [data-theme-part="panel"])[data-selected="true"] {
  outline: 2px solid hsl(var(--ring));
  outline-offset: 2px;
}
[data-theme-part="tab-indicator"] { border-radius: inherit; background: transparent; box-shadow: none; }
:is([data-theme-part="nav-item"], [data-theme-part="tab"])[data-state="active"] [data-theme-part="badge"] { background-color: transparent; color: inherit; }
`
// On phones the header, status strip and tab bar read as one flat band.
// The tab bar row keeps a small inline inset so edge marks and their offset shadows stay on screen.
export const PHONE_CHROME = `
[data-theme-part="mobile-nav"] { border-left: 0; border-right: 0; border-bottom: 0; border-radius: 0; box-shadow: none; padding-inline: 6px; }
[data-theme-part="mobile-nav"] [data-theme-part="nav-item"] { min-width: 0; overflow: hidden; }
[data-theme-part="mobile-nav"] [data-theme-part="nav-item"] > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: calc(100% + 0.25rem); }
[data-theme-part="mobile-status"] { border-top: 0; border-right: 0; border-left: 0; border-radius: 0; box-shadow: none; }
@media (max-width: 47.99rem) {
  [data-theme-part="app-header"] { border: 0; border-radius: 0; box-shadow: none; }
  [data-theme-part="app-header"] :where([data-theme-part="button"]) { border: 0; background: none; box-shadow: none; }
}
`
export const TAB_ACTIVE = '[data-theme-part="mobile-nav"] [data-theme-part="nav-item"]:is([data-state="active"], [aria-current="page"])'
export const FOCUS_RING = `:is(button, input, textarea, select, a):focus-visible { outline: 2px solid hsl(var(--ring)); outline-offset: 3px; }`
export const FOCUS_RING_TIGHT = `:is(button, input, textarea, select, a):focus-visible { outline: 2px solid hsl(var(--ring)); outline-offset: 2px; }`
