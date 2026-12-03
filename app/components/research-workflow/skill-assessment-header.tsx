import { Button } from "@/app/components/ui/button";
import type { AssessmentChatStep } from "@/lib/assessment-chat";
import type { AssessmentBundle } from "@/lib/jumpserve-assessment-bundle";
import { AssessmentChatDrawer } from "./assessment-chat-drawer";

export type SkillAssessmentHeaderPaper = Pick<AssessmentBundle["paper"], "title"> &
  Partial<Pick<AssessmentBundle["paper"], "authors" | "domain" | "url">>;

export function SkillAssessmentHeader({ paper, assessmentId, step, chatReady = true, chatInitiallyOpen, pdfHref }: {
  paper: SkillAssessmentHeaderPaper;
  assessmentId: string;
  step: AssessmentChatStep;
  chatReady?: boolean;
  chatInitiallyOpen?: boolean;
  pdfHref?: string;
}) {
  return <header className="space-y-2 break-words">
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
      <h1 className="min-w-0 text-2xl font-semibold">{paper.title}</h1>
      {chatReady ? <AssessmentChatDrawer key={`${assessmentId}:${step}`} assessmentId={assessmentId} step={step} defaultOpen={chatInitiallyOpen} />
        : <Button variant="outline" size="sm" disabled aria-label="Chat with AI is available after the assessment is saved">Chat with AI</Button>}
    </div>
    {paper.authors?.length ? <p>{paper.authors.join(", ")}</p> : null}
    {paper.domain || paper.url || pdfHref ? <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
      {paper.domain ? <span>{paper.domain}</span> : null}
      {paper.url ? <a className="text-primary underline" href={paper.url} rel="noreferrer">Source paper</a> : null}
      {pdfHref ? <a className="text-primary underline" href={pdfHref}>Download source PDF</a> : null}
    </p> : null}
  </header>;
}
