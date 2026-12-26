// Dev-only component catalog at /design-system (DEV or VITE_DESIGN_CATALOG=1).
// Screens are built from these live primitives; add variants here, not one-offs.
import { useState, useEffect } from 'react'
import { useTheme } from '@/contexts/ThemeContext'
import type { Theme } from '@/contexts/ThemeContext'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { StatusChip } from '@/components/ui/status-chip'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Switch } from '@/components/ui/switch'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipProvider } from '@/components/ui/tooltip'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { AlertTriangle, ChevronDown, CloudOff, CloudUpload, Plus, RefreshCw, Search, ShieldCheck, Trash2 } from 'lucide-react'
import { connectionStateSummary, type ConnectionStateTone } from '@/lib/connection-grouping'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ViewModeToggle, type ViewMode } from '@/components/ui/view-mode-toggle'
import { AccountSwitcher } from '@/components/common/AccountSwitcher'
import { AddonTag } from '@/components/addons/AddonTag'
import { AnimatedRefreshIcon, RoundSpinner } from '@/components/ui/AnimatedIcons'
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog'
import { SearchDialog } from '@/components/search/SearchDialog'
import { BulkSaveDialog } from '@/components/addons/BulkSaveDialog'
import { WhatsNewModal } from '@/components/WhatsNewModal'
import { PlatformSourceChip } from '@/components/addons/PlatformSourceChip'
import { InstanceTabs } from '@/components/kronorium/InstanceTabs'
import type { PlatformSourceAccount } from '@/components/addons/platform-source'


// A representative slice of the built-in catalog: dark, light and a few skins.
const CATALOG_THEMES: Theme[] = ['dark', 'light', 'sunset', 'matrix-rain', 'liquid-chrome', 'washi']

const SURFACES = [
  { cls: 'surface-card', note: 'Cards, panels' },
  { cls: 'surface-raised', note: 'Buttons, controls' },
  { cls: 'surface-well', note: 'Inputs, textareas' },
  { cls: 'surface-pill', note: 'Chips, badges' },
  { cls: 'surface-lit', note: 'Primary actions' },
  { cls: 'surface-dialog', note: 'Dialog sheets' },
]

const TEXT_ROLES = [
  { role: 'text-title', sample: 'Torrentio' },
  { role: 'text-label', sample: 'Push to Cloud' },
  { role: 'text-body', sample: 'Sync addons across 4 platforms from one place.' },
  { role: 'text-meta', sample: 'Synced 2m ago' },
  { role: 'text-caption', sample: '4 platforms' },
  { role: 'text-micro', sample: 'Protected' },
]

const TEXT_TIERS = [
  { tier: 'text-tier-strong', sample: 'Strong: addon names, current item' },
  { tier: 'text-tier-muted', sample: 'Muted: descriptions, secondary labels' },
  { tier: 'text-tier-dim', sample: 'Dim: meta, timestamps, chevrons' },
]

function Section({ title, description, children }: { title: string; description: string; children: React.ReactNode }) {
  return (
    <section className="space-y-4">
      <div className="space-y-1">
        <h2 className="text-title text-tier-strong">{title}</h2>
        <p className="text-body text-tier-muted">{description}</p>
      </div>
      {children}
    </section>
  )
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <p className="text-caption text-tier-muted">{label}</p>
      <div className="flex flex-wrap items-center gap-3">{children}</div>
    </div>
  )
}

function Specimen({ note, children }: { note: string; children: React.ReactNode }) {
  return (
    <div className="flex w-fit flex-col items-center gap-1.5">
      {children}
      <span className="text-micro text-tier-dim">{note}</span>
    </div>
  )
}

function ThemeSwitcher() {
  const { theme, setTheme, getAllThemeOptions, isLight } = useTheme()
  const options = getAllThemeOptions()
  const label = (id: Theme) => options.find((o) => o.id === id)?.label ?? id
  return (
    <div className="flex flex-wrap items-center gap-2">
      {CATALOG_THEMES.map((id) => (
        <Button key={id} size="sm" variant={theme === id ? 'default' : 'outline'} onClick={() => setTheme(id)}>
          {label(id)}
        </Button>
      ))}
      <StatusChip variant={isLight ? 'warning' : 'primary'} size="sm">
        {isLight ? 'Light palette' : 'Dark palette'}
      </StatusChip>
    </div>
  )
}

function ButtonsSection() {
  const variants = [
    ['default', 'Add Addon'],
    ['secondary', 'Push to Cloud'],
    ['outline', 'Open Torrentio'],
    ['subtle', 'Details'],
    ['success', 'Synced'],
    ['destructive', 'Remove'],
    ['ghost', 'Dismiss'],
    ['link', 'Learn more'],
  ] as const
  return (
    <Section title="Buttons" description="One recipe per intent. Sizes step in pairs; icons ride along at the control size.">
      <Row label="Variants">
        {variants.map(([variant, text]) => (
          <Specimen key={variant} note={variant}>
            <Button variant={variant}>{text}</Button>
          </Specimen>
        ))}
      </Row>
      <Row label="Sizes">
        <Specimen note="default"><Button>Add Addon</Button></Specimen>
        <Specimen note="sm"><Button size="sm">Sync</Button></Specimen>
        <Specimen note="lg"><Button size="lg">Push to Cloud</Button></Specimen>
        <Specimen note="xl"><Button size="xl">Deploy All</Button></Specimen>
      </Row>
      <Row label="Disabled">
        <Specimen note="default"><Button disabled>Add Addon</Button></Specimen>
        <Specimen note="outline"><Button variant="outline" disabled>Push to Cloud</Button></Specimen>
      </Row>
      <Row label="With icon">
        <Specimen note="leading icon"><Button><Plus /> Add Addon</Button></Specimen>
        <Specimen note="leading icon, secondary"><Button variant="secondary"><CloudUpload /> Push to Cloud</Button></Specimen>
      </Row>
      <Row label="Icon only">
        <Specimen note="icon"><Button size="icon" aria-label="Search addons"><Search /></Button></Specimen>
        <Specimen note="icon, outline"><Button size="icon" variant="outline" aria-label="Sync now"><RefreshCw /></Button></Specimen>
        <Specimen note="icon, destructive"><Button size="icon" variant="destructive" aria-label="Remove addon"><Trash2 /></Button></Specimen>
      </Row>
    </Section>
  )
}

function InputsSection() {
  return (
    <Section title="Inputs and textarea" description="Wells, not boxes: the field sits one step below its card. Error states come from aria-invalid, not a paint job.">
      <div className="grid max-w-2xl gap-4">
        <div className="space-y-1.5">
          <label htmlFor="cat-input-empty" className="text-label text-tier-muted">Addon URL</label>
          <Input id="cat-input-empty" placeholder="https://addon.example/manifest.json" />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="cat-input-filled" className="text-label text-tier-muted">Addon name</label>
          <Input id="cat-input-filled" defaultValue="Torrentio" />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="cat-input-disabled" className="text-label text-tier-muted">Install URL</label>
          <Input id="cat-input-disabled" defaultValue="https://addon.example/manifest.json" disabled />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="cat-input-error" className="text-label text-tier-muted">Addon URL</label>
          <Input id="cat-input-error" placeholder="https://addon.example/manifest.json" aria-invalid />
          <p className="text-caption text-destructive">Enter a valid addon manifest URL.</p>
        </div>
        <div className="space-y-1.5">
          <label htmlFor="cat-textarea" className="text-label text-tier-muted">Addon note</label>
          <Textarea id="cat-textarea" placeholder="Why you keep this addon, failover order, quirks..." />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="cat-textarea-filled" className="text-label text-tier-muted">Addon note</label>
          <Textarea id="cat-textarea-filled" defaultValue={'Use for 4K movie streams.\nFalls back to Torrentio 2 when rate limited.'} />
        </div>
      </div>
    </Section>
  )
}

function SwitchesSection() {
  const [keepInSync, setKeepInSync] = useState(true)
  const [autoUpdate, setAutoUpdate] = useState(false)
  return (
    <Section title="Switch and checkbox" description="Binary settings. The switch paints the accent when on; the checkbox keeps the accent on its check.">
      <Row label="Switch">
        <Specimen note="on">
          <span className="flex items-center gap-2.5">
            <Switch checked={keepInSync} onCheckedChange={setKeepInSync} />
            <span className="text-label text-tier-strong">Keep in sync</span>
          </span>
        </Specimen>
        <Specimen note="off">
          <span className="flex items-center gap-2.5">
            <Switch checked={autoUpdate} onCheckedChange={setAutoUpdate} />
            <span className="text-label text-tier-strong">Auto-update addons</span>
          </span>
        </Specimen>
        <Specimen note="disabled, on">
          <span className="flex items-center gap-2.5">
            <Switch checked disabled />
            <span className="text-label text-tier-muted">Official addons</span>
          </span>
        </Specimen>
        <Specimen note="disabled, off">
          <span className="flex items-center gap-2.5">
            <Switch disabled />
            <span className="text-label text-tier-muted">Telemetry</span>
          </span>
        </Specimen>
      </Row>
      <Row label="Checkbox (no shared radio primitive yet)">
        <Specimen note="checked">
          <span className="flex items-center gap-2.5">
            <Checkbox checked aria-label="Protected addon" />
            <span className="text-label text-tier-strong">Protected addon</span>
          </span>
        </Specimen>
        <Specimen note="unchecked">
          <span className="flex items-center gap-2.5">
            <Checkbox aria-label="Show in discover" />
            <span className="text-label text-tier-strong">Show in Discover</span>
          </span>
        </Specimen>
        <Specimen note="indeterminate">
          <span className="flex items-center gap-2.5">
            <Checkbox checked="indeterminate" aria-label="Some platforms" />
            <span className="text-label text-tier-strong">Some platforms</span>
          </span>
        </Specimen>
        <Specimen note="disabled">
          <span className="flex items-center gap-2.5">
            <Checkbox checked disabled aria-label="Locked" />
            <span className="text-label text-tier-muted">Locked by instance</span>
          </span>
        </Specimen>
      </Row>
    </Section>
  )
}

function BadgesSection() {
  return (
    <Section title="Badges and status chips" description="Pills carry status with tinted fills (--rx-fill); badges are the older solid labels.">
      <Row label="Badge variants">
        <Specimen note="default"><Badge>Installed</Badge></Specimen>
        <Specimen note="secondary"><Badge variant="secondary">4 platforms</Badge></Specimen>
        <Specimen note="destructive"><Badge variant="destructive">Failed</Badge></Specimen>
        <Specimen note="outline"><Badge variant="outline">Outdated</Badge></Specimen>
      </Row>
      <Row label="StatusChip variants">
        <Specimen note="muted"><StatusChip variant="muted">Synced 2m ago</StatusChip></Specimen>
        <Specimen note="primary"><StatusChip variant="primary">AIOStreams</StatusChip></Specimen>
        <Specimen note="success"><StatusChip variant="success">Up to date</StatusChip></Specimen>
        <Specimen note="warning"><StatusChip variant="warning">Out of date</StatusChip></Specimen>
        <Specimen note="destructive"><StatusChip variant="destructive">Sync failed</StatusChip></Specimen>
      </Row>
      <Row label="StatusChip sizes and icons">
        <Specimen note="sm"><StatusChip variant="muted" size="sm">4 platforms</StatusChip></Specimen>
        <Specimen note="md"><StatusChip variant="muted" size="md">4 platforms</StatusChip></Specimen>
        <Specimen note="with icon">
          <StatusChip variant="primary" icon={<ShieldCheck />}>Protected</StatusChip>
        </Specimen>
        <Specimen note="icon, md">
          <StatusChip variant="success" size="md" icon={<CloudUpload />}>Pushed to cloud</StatusChip>
        </Specimen>
      </Row>
    </Section>
  )
}

function CardsSection() {
  return (
    <Section title="Cards and panels" description="surface-card carries elevation; a page panel at bg-card/40 groups cards without adding chrome.">
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Torrentio</CardTitle>
            <CardDescription>Scraper addon for movies and series across 4 platforms.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <Input defaultValue="https://addon.example/manifest.json" disabled aria-label="Install URL" />
            <div className="flex flex-wrap gap-2">
              <StatusChip variant="success" size="sm">Up to date</StatusChip>
              <StatusChip variant="muted" size="sm">4 platforms</StatusChip>
            </div>
          </CardContent>
          <CardFooter className="justify-end gap-3">
            <Button variant="subtle">Cancel</Button>
            <Button>Add Addon</Button>
          </CardFooter>
        </Card>
        <div className="space-y-4">
          <div className="surface-card rounded-2xl p-4">
            <p className="text-title text-tier-strong">surface-card panel</p>
            <p className="text-body text-tier-muted">The raw recipe on a plain div: fill, 1px rim and shadow as one unit.</p>
          </div>
          <div className="bg-card/40 rounded-3xl p-6">
            <p className="text-meta text-tier-muted mb-3">Page panel (bg-card/40)</p>
            <Card>
              <CardContent className="p-4">
                <p className="text-label text-tier-strong">Card inside a page panel</p>
                <p className="text-body text-tier-muted">Layering reads from fill lightness, not heavier shadows.</p>
              </CardContent>
            </Card>
          </div>
        </div>
      </div>
    </Section>
  )
}

function DialogsSection() {
  const [dialogOpen, setDialogOpen] = useState(false)
  const [alertOpen, setAlertOpen] = useState(false)
  return (
    <Section title="Dialogs and alert dialogs" description="Sheets use surface-dialog; alert actions confirm destructive intent with a two-button footer.">
      <div className="flex flex-wrap gap-3">
        <Button variant="outline" onClick={() => setDialogOpen(true)}>Open dialog</Button>
        <AlertDialog open={alertOpen} onOpenChange={setAlertOpen}>
          <Button variant="destructive" onClick={() => setAlertOpen(true)}>Remove addon</Button>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Remove Torrentio?</AlertDialogTitle>
              <AlertDialogDescription>
                This removes the addon from 4 platforms. You can re-add it later from your saved library.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <Button variant="destructive" onClick={() => setAlertOpen(false)}>Remove</Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add Addon</DialogTitle>
            <DialogDescription>Paste a Stremio addon manifest URL. The manifest is fetched and shown before install.</DialogDescription>
          </DialogHeader>
          <div className="px-6 pb-2">
            <Input placeholder="https://addon.example/manifest.json" aria-label="Addon URL" autoFocus data-autofocus="true" />
          </div>
          <DialogFooter>
            <Button variant="subtle" onClick={() => setDialogOpen(false)}>Cancel</Button>
            <Button onClick={() => setDialogOpen(false)}><Plus /> Add Addon</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Section>
  )
}

function MenusSection() {
  return (
    <Section title="Menus, tabs and overlays" description="Dropdowns, tabs, tooltips and popovers all share the same rim and fill language.">
      <Row label="Dropdown menu">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline">Account actions <ChevronDown /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem>Push to Cloud</DropdownMenuItem>
            <DropdownMenuItem>Pull from Cloud</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem>Copy install URL</DropdownMenuItem>
            <DropdownMenuItem destructive>Remove addon</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </Row>
      <Row label="Tabs">
        <Tabs defaultValue="installed" className="w-full max-w-md">
          <TabsList>
            <TabsTrigger value="installed">Installed</TabsTrigger>
            <TabsTrigger value="saved">Saved</TabsTrigger>
            <TabsTrigger value="discover">Discover</TabsTrigger>
          </TabsList>
          <TabsContent value="installed">
            <div className="surface-card rounded-2xl p-4">
              <p className="text-label text-tier-strong">Torrentio</p>
              <p className="text-body text-tier-muted">Synced 2m ago to 4 platforms.</p>
            </div>
          </TabsContent>
          <TabsContent value="saved">
            <div className="surface-card rounded-2xl p-4">
              <p className="text-label text-tier-strong">Saved library</p>
              <p className="text-body text-tier-muted">Addons you keep for later, ready to install in one tap.</p>
            </div>
          </TabsContent>
          <TabsContent value="discover">
            <div className="surface-card rounded-2xl p-4">
              <p className="text-label text-tier-strong">Discover</p>
              <p className="text-body text-tier-muted">Fresh addons picked from the community.</p>
            </div>
          </TabsContent>
        </Tabs>
      </Row>
      <Row label="Tooltip and popover">
        <Tooltip content="Push all addon changes to the cloud">
          <Button variant="outline">Hover for tooltip</Button>
        </Tooltip>
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline">Open popover</Button>
          </PopoverTrigger>
          <PopoverContent className="w-72 space-y-3">
            <p className="text-label text-tier-strong">Push to Cloud</p>
            <p className="text-body text-tier-muted">Uploads this account's addon list so every device converges on it.</p>
            <div className="flex justify-end">
              <Button size="sm"><CloudUpload /> Push to Cloud</Button>
            </div>
          </PopoverContent>
        </Popover>
      </Row>
    </Section>
  )
}

function SurfacesSection() {
  return (
    <Section title="Surface recipes" description="Six recipes, one rim and shadow language. Every ingredient derives from the live palette, so themes repaint them.">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {SURFACES.map((surface) => (
          <div key={surface.cls} className={`${surface.cls} rounded-2xl p-4 ${surface.cls === 'surface-lit' ? 'text-primary-foreground' : ''}`}>
            <p className="text-label">{surface.cls}</p>
            <p className="text-meta opacity-80">{surface.note}</p>
          </div>
        ))}
      </div>
    </Section>
  )
}

function TypeSection() {
  return (
    <Section title="Text roles and tiers" description="One size, weight and line height per role; colour comes from the three tiers.">
      <div className="space-y-3">
        {TEXT_ROLES.map((entry) => (
          <div key={entry.role} className="flex items-baseline gap-4">
            <span className="w-28 shrink-0 text-micro text-tier-dim">{entry.role}</span>
            <p className={entry.role}>{entry.sample}</p>
          </div>
        ))}
      </div>
      <div className="space-y-3">
        {TEXT_TIERS.map((entry) => (
          <div key={entry.tier} className="flex items-baseline gap-4">
            <span className="w-28 shrink-0 text-micro text-tier-dim">{entry.tier}</span>
            <p className={`text-body ${entry.tier}`}>{entry.sample}</p>
          </div>
        ))}
      </div>
    </Section>
  )
}

function QuietSurfacesSection() {
  return (
    <Section title="Quiet account surfaces" description="Error panels stay borderless: bare icon, muted body, pill actions. Colour lives on the title only.">
      <div className="surface-card max-w-md rounded-2xl p-4">
        <div className="flex items-start gap-2.5">
          <CloudOff className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-warning">Could not reach this account</p>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">The server did not answer. Your addons are unchanged; retry when it is back.</p>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="outline" className="h-9 gap-2 rounded-full px-4 text-xs font-semibold"><RefreshCw className="h-3.5 w-3.5" />Retry sync</Button>
        </div>
      </div>
      <div className="mt-3 flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
        <span>Quiet footnote pattern: muted text, warning colour only on the icon.</span>
      </div>
    </Section>
  )
}

const STATE_DOT: Record<ConnectionStateTone, string> = {
  success: 'bg-success',
  warning: 'bg-warning',
  destructive: 'bg-destructive',
  muted: 'bg-muted-foreground/50',
}

function ConnectionTonesSection() {
  const states = [
    connectionStateSummary({ enabled: true, status: 'active' }),
    connectionStateSummary({ enabled: true, status: 'pending' }),
    connectionStateSummary({ enabled: true, status: 'degraded' }),
    connectionStateSummary({ enabled: true, status: 'error' }),
    connectionStateSummary({ enabled: true, status: 'expired' }),
    connectionStateSummary({ enabled: true, status: 'active', needsSignIn: true }),
    connectionStateSummary({ enabled: false, status: 'active' }),
  ]
  return (
    <Section title="Connection state tones" description="Six-pixel dot plus a short label; the full detail sentence rides in the tooltip.">
      <div className="surface-card max-w-md space-y-2 rounded-2xl p-4">
        {states.map((state) => (
          <Tooltip key={state.label} content={state.detail} className="max-w-[min(20rem,calc(100vw-2rem))] whitespace-normal leading-relaxed">
            <span tabIndex={0} className="inline-flex items-center gap-1.5 rounded-full px-1 py-0.5 text-xs font-medium text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATE_DOT[state.tone]}`} />
              {state.label}
            </span>
          </Tooltip>
        ))}
      </div>
    </Section>
  )
}

function FilterPairSection() {
  const [user, setUser] = useState('all')
  const [period, setPeriod] = useState('all')
  const accounts = [
    { id: 'demo-1', name: 'Demo Account', email: 'demo@example.com' },
    { id: 'demo-2', name: 'Second Account', email: 'second@example.com' },
  ]
  return (
    <Section title="Matched filter triggers" description="All Users and All Time share one recipe: surface-raised, same height, same chevron, same hover.">
      <div className="flex flex-wrap items-center gap-2">
        <AccountSwitcher mode="filter" accounts={accounts} selectedId={user} onSelect={setUser} allLabel="All Users" placeholder="Search users..." buttonClassName="surface-raised hover:brightness-110 transition-[filter,background-color] phone-target inline-flex h-8 w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-xl px-3 text-xs font-medium text-foreground sm:w-[160px]" />
        <Select value={period} onValueChange={setPeriod}>
          <SelectTrigger className="phone-target h-8 w-full text-xs font-medium sm:w-[120px]"><SelectValue placeholder="All Time" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Time</SelectItem>
            <SelectItem value="24h">Last 24 Hours</SelectItem>
            <SelectItem value="7d">Last 7 Days</SelectItem>
            <SelectItem value="30d">Last 30 Days</SelectItem>
          </SelectContent>
        </Select>
      </div>
    </Section>
  )
}

function ViewToggleSection() {
  const [mode, setMode] = useState<ViewMode>('grid')
  return (
    <Section title="Capsule view toggles" description="Sunken well track with a lifted pill thumb. One shared toggle for every grid and list switcher.">
      <Row label="ViewModeToggle (live)">
        <ViewModeToggle value={mode} onChange={setMode} />
        <StatusChip size="sm" variant="muted">{mode}</StatusChip>
      </Row>
    </Section>
  )
}

function ExtraChipsSection() {
  const demoAccount = { id: 'demo', name: 'Demo Account', connections: [] } as unknown as PlatformSourceAccount
  return (
    <Section title="Tags and source chips" description="Calm addon tags, the update pill, and the platform source chip in their live recipes.">
      <Row label="AddonTag">
        <AddonTag tag="me" />
        <AddonTag tag="movies" />
        <AddonTag tag="anime" isCompact />
      </Row>
      <Row label="Update pill and platform source">
        <StatusChip size="xs" variant="primary">Update</StatusChip>
        <PlatformSourceChip account={demoAccount} accounts={[demoAccount]} />
      </Row>
    </Section>
  )
}

function InstancesSection() {
  return (
    <Section title="Public instances" description="One tab per hoster: stable first, beta divided below it. Names carry no possessive.">
      <InstanceTabs />
    </Section>
  )
}

function ModalLauncherSection() {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [bulkOpen, setBulkOpen] = useState(false)
  const [whatsNewOpen, setWhatsNewOpen] = useState(false)
  useEffect(() => { if (new URLSearchParams(window.location.search).has('open-search')) setSearchOpen(true) }, [])
  return (
    <Section title="Dialog launcher matrix" description="Real modal families, one click each. Synthetic props only; nothing is saved.">
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={() => setConfirmOpen(true)}>ConfirmationDialog</Button>
        <Button variant="outline" onClick={() => setSearchOpen(true)}>SearchDialog</Button>
        <Button variant="outline" onClick={() => setBulkOpen(true)}>BulkSaveDialog</Button>
        <Button variant="outline" onClick={() => setWhatsNewOpen(true)}>WhatsNewModal</Button>
      </div>
      <ConfirmationDialog open={confirmOpen} onOpenChange={setConfirmOpen} title="Design system demo" description="This is the real shared confirmation dialog with its Wave-3 footer." confirmText="Confirm" onConfirm={() => setConfirmOpen(false)} impactItems={['No data changes', 'Synthetic demo only']} />
      <SearchDialog open={searchOpen} onOpenChange={setSearchOpen} onResultClick={() => setSearchOpen(false)} />
      <BulkSaveDialog open={bulkOpen} onOpenChange={setBulkOpen} addons={[]} accountId="demo" title="Save Addons to Library (demo)" />
      <WhatsNewModal triggerOpen={whatsNewOpen} onOpenChange={setWhatsNewOpen} />
    </Section>
  )
}

function StatesSection() {
  return (
    <Section title="Loading and refreshing states" description="Spinners and refresh glyphs in their live sizes.">
      <Row label="Spinners">
        <RoundSpinner className="h-5 w-5" />
        <AnimatedRefreshIcon className="h-4 w-4" isAnimating />
        <AnimatedRefreshIcon className="h-4 w-4" isAnimating={false} />
      </Row>
      <Row label="Error banner (quiet surface)">
        <div className="surface-card flex max-w-md items-start gap-2.5 rounded-2xl p-4">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
          <div><p className="text-sm font-medium text-warning">Something went wrong</p><p className="mt-0.5 text-xs text-muted-foreground">The demo error banner stays borderless and calm.</p></div>
        </div>
      </Row>
    </Section>
  )
}

function StudioControls({ phone, setPhone, section, setSection }: { phone: boolean; setPhone: (v: boolean) => void; section: string; setSection: (v: string) => void }) {
  const jump = [
    ['controls', 'Controls'], ['chips', 'Chips'], ['surfaces', 'Surfaces'], ['modals', 'Modals'], ['states', 'States'],
  ] as const
  return (
    <div className="sticky top-0 z-40 -mx-6 border-b border-border/30 bg-background/95 px-6 py-3 backdrop-blur">
      <div className="flex flex-wrap items-center gap-2">
        <ThemeSwitcher />
        <span aria-hidden="true" className="hidden h-6 w-px bg-border/50 sm:block" />
        <div className="surface-well inline-flex items-center gap-0.5 rounded-full p-0.5" role="group" aria-label="Preview size">
          <button type="button" onClick={() => setPhone(false)} aria-pressed={!phone} className={!phone ? 'surface-raised rounded-full px-3 py-1 text-xs font-medium text-foreground' : 'rounded-full px-3 py-1 text-xs font-medium text-muted-foreground hover:text-foreground'}>Desktop</button>
          <button type="button" onClick={() => setPhone(true)} aria-pressed={phone} className={phone ? 'surface-raised rounded-full px-3 py-1 text-xs font-medium text-foreground' : 'rounded-full px-3 py-1 text-xs font-medium text-muted-foreground hover:text-foreground'}>Phone 390px</button>
        </div>
        {jump.map(([id, label]) => (
          <button key={id} type="button" onClick={() => setSection(id)} aria-pressed={section === id} className={section === id ? 'surface-raised rounded-full px-3 py-1 text-xs font-medium text-foreground' : 'rounded-full px-3 py-1 text-xs font-medium text-muted-foreground hover:text-foreground'}>{label}</button>
        ))}
      </div>
    </div>
  )
}

export function DesignSystemPage() {
  const [phone, setPhone] = useState(() => new URLSearchParams(window.location.search).has('phone'))
  const [section, setSection] = useState('controls')
  return (
    <TooltipProvider>
    <div className="min-h-screen bg-background text-foreground">
      <StudioControls phone={phone} setPhone={setPhone} section={section} setSection={setSection} />
      <main className={phone ? 'mx-auto w-[390px] max-w-full space-y-12 px-4 py-10 sm:px-6' : 'mx-auto max-w-5xl space-y-12 px-6 py-10'}>
        <header className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-meta text-primary">Dev-only catalog</p>
            <Button variant="ghost" size="sm" asChild>
              <a href="/">Back to app</a>
            </Button>
          </div>
          <h1 className="text-2xl font-semibold tracking-tight">AIOManager design system</h1>
          <p className="max-w-2xl text-body text-tier-muted">
            Every shared primitive, live. Screens are built from these; a new need becomes a variant here, not a one-off style.
            Switch themes to check each one against both palette families.
          </p>
        </header>
        <div id="controls" className="space-y-12"><ButtonsSection /></div>
        <FilterPairSection />
        <ViewToggleSection />
        <InputsSection />
        <SwitchesSection />
        <div id="chips"><BadgesSection /><ExtraChipsSection /></div>
        <CardsSection />
        <InstancesSection />
        <div id="modals"><DialogsSection /><ModalLauncherSection /></div>
        <MenusSection />
        <div id="surfaces"><SurfacesSection /></div>
        <QuietSurfacesSection />
        <ConnectionTonesSection />
        <div id="states"><StatesSection /></div>
        <TypeSection />
      </main>
    </div>
    </TooltipProvider>
  )
}

export default DesignSystemPage
