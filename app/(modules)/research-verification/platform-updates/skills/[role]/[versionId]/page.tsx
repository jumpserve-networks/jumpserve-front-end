import Link from "next/link";
import { notFound } from "next/navigation";
import { requireGoogleUser } from "@/lib/auth";
import { getSkillInstructions } from "@/lib/jumpserve-mcp-store";
import { isSkillRole, SKILL_LABELS } from "@/lib/jumpserve-skill-instructions";
import { PLATFORM_UPDATES_PATH, skillInstructionRevisionPath } from "@/lib/platform-updates";
import { isResearchId } from "@/lib/research-experiment-queue";

export const metadata = { title: "Skill Instruction Revision" };

export default async function SkillInstructionRevisionPage({ params }: { params: Promise<{ role: string; versionId: string }> }) {
  const { role, versionId } = await params;
  if (!isSkillRole(role) || !isResearchId(versionId)) notFound();
  const path = skillInstructionRevisionPath(role, versionId);
  await requireGoogleUser(path);
  const revision = await getSkillInstructions(role, versionId).catch(() => undefined);
  if (revision === null) notFound();

  return <main className="mx-auto max-w-5xl space-y-6 px-4 py-6">
    <Link href={PLATFORM_UPDATES_PATH} className="text-sm underline underline-offset-4">Skill instruction history</Link>
    <h1 className="text-2xl font-semibold tracking-tight">{SKILL_LABELS[role]} {revision?.version_number ? `v${revision.version_number}` : "instructions"}</h1>
    {revision ? <>
      <pre aria-label="Skill instructions" className="content-panel whitespace-pre-wrap rounded-lg border bg-muted/30 p-4 font-mono text-sm leading-relaxed [overflow-wrap:anywhere]">{revision.instructions}</pre>
      <dl className="space-y-1 text-sm"><dt className="text-muted-foreground">Content SHA-256</dt><dd className="break-all font-mono text-xs">{revision.sha256}</dd></dl>
    </> : <div role="alert" className="content-panel space-y-3 rounded-lg border p-5 text-sm">
      <p>This skill instruction revision is temporarily unavailable.</p>
      <a href={path} className="underline">Try again</a>
    </div>}
  </main>;
}
