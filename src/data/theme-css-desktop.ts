// DESKTOP / OS-INSPIRED THEMES · 2026-10 · user-approved set
// Modern Windows homage, synthesized purely in CSS on
// the app's data-theme-part tree: titlebar-like headers, taskbar-like nav,
// window-edge cards, era-correct type and selected states. Inspired-by, not
// pixel clones: no OS assets, no glyph-emoji chrome, every decoration is an
// inert pseudo-element (pointer-events: none) so real actions stay clickable
// and focus stays visible. Mostly static by design; any motion is guarded.
// On phones the header, status strip and tab bar read as one flat band.
// The tab bar row keeps a small inline inset so edge marks and their offset shadows stay on screen.

import { ACTIONS, FIELDS, FOCUS_RING_TIGHT as FOCUS_RING, ITEMS, PHONE_CHROME, STATE_DETAILS_BARE as STATE_DETAILS, SURFACES, TOGGLES } from './theme-css-shared.ts'

export const WIN_MODERN_CSS = `/* MODERN WINDOWS · Calm mica light: soft rounding, hairline edges, accent bar. */
body { font-family: 'Segoe UI Variable', 'Segoe UI', system-ui, sans-serif; }
[data-theme-part="app-shell"] {
  background-color: hsl(var(--background));
  background-image: radial-gradient(ellipse at 18% 0%, hsl(205 60% 92%), transparent 55%), radial-gradient(ellipse at 90% 100%, hsl(260 40% 92%), transparent 50%);
}
/* Mica layers: near-solid planes, hairline borders, soft depth. */
${SURFACES} {
  background: hsl(var(--card) / .92); border: 1px solid hsl(var(--border)); border-radius: 8px;
  box-shadow: 0 2px 6px hsl(222 30% 30% / .08), 0 8px 24px hsl(222 30% 30% / .06);
}
[data-theme-part="app-header"] {
  background: hsl(var(--card) / .88); border: 1px solid hsl(var(--border)); border-radius: 8px;
  box-shadow: 0 1px 3px hsl(222 30% 30% / .08);
}
[data-theme-part="app-header"]::after {
  content: ''; position: absolute; top: 50%; right: 12px; translate: 0 -50%; width: 40px; height: 10px; pointer-events: none;
  background-image: linear-gradient(hsl(var(--primary)), hsl(var(--primary))), linear-gradient(hsl(var(--primary)), hsl(var(--primary))), linear-gradient(hsl(var(--primary)), hsl(var(--primary)));
  background-size: 10px 1.5px; background-position: 0 4px, 15px 4px, 30px 4px; background-repeat: no-repeat; opacity: .75;
}
/* Modern taskbar: centered pill with an accent underline on the active item. */
[data-theme-part="app-nav"] { background: hsl(var(--card) / .8); border: 1px solid hsl(var(--border)); border-radius: 10px; box-shadow: 0 2px 8px hsl(222 30% 30% / .08); }
[data-theme-part="nav-item"] { border-radius: 5px; font-weight: 600; position: relative; }
[data-theme-part="nav-item"]:is([data-state="active"], [aria-current="page"]) {
  background: hsl(var(--primary) / .12); color: hsl(var(--primary)); box-shadow: inset 0 -2.5px 0 hsl(var(--primary)); border-radius: 5px 5px 3px 3px;
}
${ACTIONS} { background: hsl(var(--muted) / .6); border: 1px solid hsl(var(--border)); border-radius: 5px; font-weight: 600; box-shadow: 0 1px 2px hsl(222 30% 30% / .1); }
${ACTIONS}:is([data-state="active"], [aria-selected="true"]) { background: hsl(var(--primary)); color: hsl(var(--primary-foreground)); --foreground: var(--primary-foreground); --muted-foreground: var(--primary-foreground); border-color: transparent; }
${FIELDS} { background: hsl(0 0% 100% / .85); border: 1px solid hsl(var(--border)); border-radius: 5px; box-shadow: inset 0 -1px 0 hsl(var(--primary) / .35); color: hsl(222 30% 14%); }
${FIELDS}:focus { border-color: hsl(var(--primary) / .7); }
${ITEMS} { border-radius: 4px; }
${ITEMS}:is(:hover, [data-highlighted]) { background: hsl(var(--primary) / .1); }
${TOGGLES} { border-radius: 4px; }
[data-theme-part="badge"] { border: 1px solid hsl(var(--primary) / .5); border-radius: 5px; background: hsl(var(--primary) / .1); font-weight: 600; }
[data-theme-part="progress"] { background: hsl(var(--muted)); border-radius: 999px; overflow: hidden; }
[data-theme-part="progress-indicator"] { background: hsl(var(--primary)); border-radius: 999px; }
[data-theme-part="scroll-thumb"] { background: hsl(222 15% 70%); border-radius: 999px; }
${STATE_DETAILS}
${FOCUS_RING}
${PHONE_CHROME}
[data-theme-part="mobile-status"] { background: hsl(var(--card) / .88); }
`
