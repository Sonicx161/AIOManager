import { Copy } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { toast } from '@/hooks/use-toast'
import { copyToClipboard } from '@/lib/clipboard'

/** One copy-ready value; long values wrap instead of overflowing. */
export function CopyField({ label, value, display, hint }: { label: string; value: string; display?: string; hint?: string }) {
    const copy = async () => {
        if (await copyToClipboard(value)) {
            toast({ title: `${label} copied` })
        } else {
            toast({ title: `Could not copy ${label.toLowerCase()}`, variant: 'destructive' })
        }
    }
    return <div className="flex min-w-0 items-start gap-2 py-2 first:pt-0 last:pb-0">
        <div className="min-w-0 flex-1">
            <p className="text-xs text-muted-foreground">{label}</p>
            <p className="break-all font-mono text-xs">{display ?? value}</p>
            {hint && <p className="mt-0.5 text-[11px] text-muted-foreground">{hint}</p>}
        </div>
        <Button type="button" variant="ghost" size="sm" className="h-8 shrink-0 gap-1 px-2 text-xs" onClick={() => void copy()} aria-label={`Copy ${label.toLowerCase()}`}>
            <Copy className="h-3.5 w-3.5" />
            Copy
        </Button>
    </div>
}
