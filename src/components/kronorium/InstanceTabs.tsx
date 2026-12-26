import { instances } from '@/lib/instances';
import { StatusChip } from '@/components/ui/status-chip';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

function channelOf(name: string): string {
  if (/beta/i.test(name)) return 'beta';
  if (/nightly/i.test(name)) return 'nightly';
  return 'stable';
}
function hosterKey(inst: (typeof instances)[number]): string {
  return inst.name.replace(/\s*\((beta|nightly)\)/i, '').trim().toLowerCase();
}
interface HosterGroup { key: string; label: string; items: (typeof instances)[number][] }
function groupByHoster(): HosterGroup[] {
  const byKey = new Map<string, (typeof instances)[number][]>();
  for (const inst of instances) {
    const k = hosterKey(inst);
    byKey.set(k, [...(byKey.get(k) ?? []), inst]);
  }
  const order: Record<string, number> = { stable: 0, beta: 1, nightly: 2 };
  return [...byKey.entries()].map(([key, items]) => ({
    key,
    label: items[0].name.replace(/\s*\((beta|nightly)\)/i, '').trim(),
    items: [...items].sort((a, b) => (order[channelOf(a.name)] ?? 0) - (order[channelOf(b.name)] ?? 0)),
  }));
}
function InstanceCard({ instance }: { instance: (typeof instances)[number] }) {
  const channel = channelOf(instance.name);
  const clean = instance.name.replace(/\s*\((beta|nightly)\)/i, '').trim();
  return (
    <div className="surface-card surface-hover rounded-2xl p-4 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-foreground">{clean}</span>
        <StatusChip size="xs" variant={channel === 'stable' ? 'success' : 'warning'}>{channel === 'stable' ? 'Stable' : channel === 'beta' ? 'Beta' : 'Nightly'}</StatusChip>
      </div>
      {instance.hostedBy && (
        <p className="text-sm text-muted-foreground">
          Hosted by{' '}
          {instance.hostedByUrl ? (
            <a href={instance.hostedByUrl} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">{instance.hostedBy}</a>
          ) : instance.hostedBy}
          .
        </p>
      )}
      {instance.description && <p className="text-sm text-muted-foreground">{instance.description}</p>}
      {instance.warning && <div className="surface-well rounded-xl p-3 text-sm text-warning">{instance.warning}</div>}
      <p className="text-sm"><span className="text-muted-foreground">URL: </span><a href={instance.url} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline break-all">{instance.url.replace('https://', '')}</a></p>
    </div>
  );
}
// One tab per hoster; stable leads, pre-release channels sit below a divider.
export function InstanceTabs() {
  const groups = groupByHoster();
  if (groups.length === 0) return null;
  return (
    <Tabs defaultValue={groups[0].key} className="space-y-3">
      <TabsList aria-label="Instance hosters">
        {groups.map((group) => (
          <TabsTrigger key={group.key} value={group.key}>{group.label}</TabsTrigger>
        ))}
      </TabsList>
      {groups.map((group) => {
        const stable = group.items.filter((item) => channelOf(item.name) === 'stable');
        const preRelease = group.items.filter((item) => channelOf(item.name) !== 'stable');
        const showDivider = stable.length > 0 && preRelease.length > 0;
        return (
          <TabsContent key={group.key} value={group.key} aria-label={group.label} className="space-y-3">
            {stable.map((instance) => <InstanceCard key={instance.id} instance={instance} />)}
            {preRelease.map((instance, index) => (
              <div key={instance.id} className="space-y-3">
                {showDivider && index === 0 && (
                  <div className="flex items-center gap-3 pt-1" aria-hidden="true">
                    <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Pre-release</span>
                    <span className="h-px flex-1 bg-border/60" />
                  </div>
                )}
                <InstanceCard instance={instance} />
              </div>
            ))}
          </TabsContent>
        );
      })}
    </Tabs>
  );
}
