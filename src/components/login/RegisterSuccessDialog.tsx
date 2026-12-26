import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { CopyButton } from '@/components/ui/copy-button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { Rocket, ShieldAlert } from 'lucide-react'

interface RegisterSuccessDialogProps {
    registeredId: string
    hasCopied: boolean
    onCopied: () => void
    onEnter: () => void
    onClose: () => void
}

export function RegisterSuccessDialog({ registeredId, hasCopied, onCopied, onEnter, onClose }: RegisterSuccessDialogProps) {
    return (
        <Dialog open onOpenChange={(open) => { if (!open && !hasCopied) return; if (!open) onClose() }}>
            <DialogContent className="sm:max-w-md" hideClose>
                <DialogHeader className="pr-12">
                    <div className="flex justify-center mb-4">
                        <div className="h-12 w-12 rounded-full bg-success/10 flex items-center justify-center">
                            <Rocket className="h-6 w-6 text-success" />
                        </div>
                    </div>
                    <DialogTitle className="text-center">Account created</DialogTitle>
                    <DialogDescription className="text-center pt-2">
                        Save this UUID. It is the only way to sign in again.
                    </DialogDescription>
                </DialogHeader>

                <div className="space-y-4 py-4">
                    <div className="space-y-2">
                        <Label className="text-xs font-medium text-muted-foreground uppercase">Account UUID</Label>
                        <div className="relative group">
                            <div data-theme-part="field" className="p-4 bg-success/10 rounded-lg border border-success/20 flex items-center justify-between gap-3 group-hover:border-success/40 transition-colors">
                                <code
                                    className="text-sm font-mono font-bold break-all text-success"
                                    onCopy={onCopied}
                                >
                                    {registeredId}
                                </code>
                                <CopyButton
                                    value={registeredId}
                                    className="shrink-0 h-10 w-10"
                                    iconSize={16}
                                    onCopied={onCopied}
                                />
                            </div>
                        </div>
                        {!hasCopied && (
                            <p className="text-xs text-muted-foreground">Copy your UUID above before continuing. Select it and press Ctrl+C if the button does not work.</p>
                        )}
                    </div>

                    <div data-theme-tone="status" data-theme-part="panel" className="bg-warning/10 border border-warning/20 rounded-lg p-3 space-y-2">
                        <div className="flex items-center gap-2 text-warning font-semibold text-xs uppercase">
                            <ShieldAlert className="h-4 w-4" />
                            No password reset
                        </div>
                        <p className="text-xs text-muted-foreground leading-relaxed">
                            AIOManager does not store your password. If you lose this UUID or password, the encrypted data cannot be recovered.
                        </p>
                    </div>
                </div>

                <DialogFooter className="sm:justify-center flex-col gap-2">
                    <Button
                        className="w-full font-semibold"
                        size="xl"
                        onClick={onEnter}
                        disabled={!hasCopied}
                    >
                        Enter dashboard
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
