import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { CAREER_COPY } from "@/lib/career/copy";
import { useSettingsStore } from "@/stores/settings-store";

export interface ResumeHeaderFields {
  fullName: string;
  email: string;
  phone: string;
  cityRegion: string;
  linkedinUrl?: string;
  githubUrl?: string;
  portfolioUrl?: string;
}

/** True when core contact fields needed for a complete resume header are blank. */
export function isResumeProfileIncomplete(header: ResumeHeaderFields): boolean {
  return !header.fullName.trim() || !header.email.trim();
}

/**
 * Shared Resume profile dialog triggered from `CareerHeader` (and linked from
 * Synthesize when required contact details are missing). Reads and writes
 * directly to `useSettingsStore` as the single source of truth.
 */
export function ResumeProfileDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const resumeHeader = useSettingsStore((s) => s.resumeHeader);
  const setResumeHeader = useSettingsStore((s) => s.setResumeHeader);
  const resumeSummary = useSettingsStore((s) => s.resumeSummary);
  const setResumeSummary = useSettingsStore((s) => s.setResumeSummary);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{CAREER_COPY.resumeProfileTitle}</DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            {CAREER_COPY.resumeProfileDescription}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-1">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="profile-full-name">Full name</Label>
              <Input
                id="profile-full-name"
                value={resumeHeader.fullName}
                onChange={(e) => setResumeHeader({ fullName: e.target.value })}
                placeholder="Ada Lovelace"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="profile-email">Email</Label>
              <Input
                id="profile-email"
                type="email"
                value={resumeHeader.email}
                onChange={(e) => setResumeHeader({ email: e.target.value })}
                placeholder="ada@example.com"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="profile-phone">Phone</Label>
              <Input
                id="profile-phone"
                value={resumeHeader.phone}
                onChange={(e) => setResumeHeader({ phone: e.target.value })}
                placeholder="+1 555 0100"
              />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="profile-city">City / region</Label>
              <Input
                id="profile-city"
                value={resumeHeader.cityRegion}
                onChange={(e) =>
                  setResumeHeader({ cityRegion: e.target.value })
                }
                placeholder="San Francisco, CA"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="profile-linkedin">LinkedIn URL</Label>
              <Input
                id="profile-linkedin"
                value={resumeHeader.linkedinUrl ?? ""}
                onChange={(e) =>
                  setResumeHeader({ linkedinUrl: e.target.value })
                }
                placeholder="https://linkedin.com/in/…"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="profile-github">GitHub URL</Label>
              <Input
                id="profile-github"
                value={resumeHeader.githubUrl ?? ""}
                onChange={(e) => setResumeHeader({ githubUrl: e.target.value })}
                placeholder="https://github.com/…"
              />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="profile-portfolio">Portfolio URL</Label>
              <Input
                id="profile-portfolio"
                value={resumeHeader.portfolioUrl ?? ""}
                onChange={(e) =>
                  setResumeHeader({ portfolioUrl: e.target.value })
                }
                placeholder="https://…"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="profile-summary">Professional summary</Label>
            <Textarea
              id="profile-summary"
              value={resumeSummary}
              onChange={(e) => setResumeSummary(e.target.value)}
              placeholder="Optional fallback summary used if an AI summary cannot be generated."
              className="min-h-[84px] resize-y text-xs leading-relaxed"
            />
          </div>
        </div>

        <DialogFooter>
          <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
