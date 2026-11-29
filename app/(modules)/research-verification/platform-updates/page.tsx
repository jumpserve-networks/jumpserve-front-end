import Link from "next/link";
import { notFound } from "next/navigation";
import { requireGoogleUser } from "@/lib/auth";
import { PLATFORM_UPDATES_PATH, skillInstructionRevisionPath } from "@/lib/platform-updates";
import { SKILL_LABELS, SKILL_ROLES } from "@/lib/jumpserve-skill-instructions";
import { listSkillInstructionRevisions } from "@/lib/jumpserve-mcp-store";
import { Badge } from "@/app/components/ui/badge";
import { LocalDateTime } from "@/app/components/user-preferences";

export const metadata = { title: "Platform Updates" };
export default async function PlatformUpdatesPage({ searchParams }: { searchParams: Promise<{ view?: string | string[] }> }) {
  const { view } = await searchParams;
  if (view === "activity" || (Array.isArray(view) && view.includes("activity"))) notFound();

  await requireGoogleUser(PLATFORM_UPDATES_PATH);
  const revisions = await listSkillInstructionRevisions().catch(() => null);
  return <main className="mx-auto max-w-5xl space-y-6 px-4 py-6">
    <h1 className="text-2xl font-semibold tracking-tight">Skill instruction history</h1>
    {revisions === null ? <div role="alert" className="content-panel space-y-3 rounded-lg border p-5 text-sm">
      <p>Skill instruction history is temporarily unavailable.</p>
      <a href={PLATFORM_UPDATES_PATH} className="underline">Try again</a>
    </div> : SKILL_ROLES.map(role => {
      const history = revisions.filter(revision => revision.role === role);
      const heading = `${role}-revisions`;
      return <section key={role} aria-labelledby={heading} className="space-y-3">
        <h2 id={heading} className="text-lg font-semibold">{SKILL_LABELS[role]}</h2>
        {history.length ? <ul className="content-panel divide-y rounded-lg border">{history.map(revision => <li key={revision.version_id}
          className="flex flex-wrap items-start justify-between gap-2 px-4 py-3">
          <div className="space-y-1">
            <Link href={skillInstructionRevisionPath(role, revision.version_id)} prefetch={false}
              aria-label={`${SKILL_LABELS[role]} v${revision.version_number}`} className="font-medium underline underline-offset-4">v{revision.version_number}</Link>
            <p className="text-sm text-muted-foreground">Published <LocalDateTime value={revision.first_published_at} /></p>
            {revision.last_published_at !== revision.first_published_at ? <p className="text-sm text-muted-foreground">
              Last reactivated <LocalDateTime value={revision.last_published_at} />
            </p> : null}
          </div>
          <Badge variant={revision.active ? "default" : "secondary"}>{revision.active ? "Active" : "Published"}</Badge>
        </li>)}</ul> : <p className="text-sm text-muted-foreground">No published revisions yet.</p>}
      </section>;
    })}
  </main>;
}
