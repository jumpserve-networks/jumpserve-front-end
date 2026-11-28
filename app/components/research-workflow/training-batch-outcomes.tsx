import type { TrainingBatchPaper } from "@/lib/training-batch";
import { cn } from "@/lib/utils";

const paperOutcomes = {
  passed: { label: "Passed", symbol: "✓", color: "bg-success text-background" },
  imperfect: { label: "Imperfect", symbol: "•", color: "bg-warning text-background" },
  error: { label: "Error", symbol: "×", color: "bg-destructive text-destructive-foreground" },
  unfinished: { label: "Unfinished", symbol: "–", color: "bg-muted text-muted-foreground ring-1 ring-inset ring-border" },
} as const;

type PaperOutcome = keyof typeof paperOutcomes;

const paperStatuses: Record<TrainingBatchPaper["status"], { outcome: PaperOutcome; label: string }> = {
  passed: { outcome: "passed", label: "Passed" },
  completed: { outcome: "imperfect", label: "Imperfect" },
  generation_error: { outcome: "error", label: "Generation error" },
  verification_error: { outcome: "error", label: "Verification error" },
  pending: { outcome: "unfinished", label: "Pending" },
  generating: { outcome: "unfinished", label: "Generating" },
  verifying: { outcome: "unfinished", label: "Verifying" },
  stopped: { outcome: "unfinished", label: "Stopped" },
  interrupted: { outcome: "unfinished", label: "Interrupted" },
};

function OutcomeSquare({ outcome, fullWidth = false }: {
  outcome: (typeof paperOutcomes)[PaperOutcome];
  fullWidth?: boolean;
}) {
  return <span aria-hidden="true" className={cn(
    "inline-flex shrink-0 items-center justify-center rounded-xs text-xs leading-none font-semibold",
    fullWidth ? "aspect-square w-full sm:text-base" : "size-4",
    outcome.color,
  )}>{outcome.symbol}</span>;
}

export function TrainingBatchOutcomeLegend() {
  return <ul role="list" aria-label="Paper outcome legend" className="flex flex-wrap gap-x-4 gap-y-2 border-b px-3 py-2 text-xs text-muted-foreground">
    {Object.values(paperOutcomes).map(outcome => <li key={outcome.label} className="flex items-center gap-1.5">
      <OutcomeSquare outcome={outcome} />
      {outcome.label}
    </li>)}
  </ul>;
}

export function TrainingBatchOutcomeSquares({ batchId, papers, fullWidth = false }: {
  batchId: number;
  papers: readonly Pick<TrainingBatchPaper, "id" | "fileName" | "status">[];
  fullWidth?: boolean;
}) {
  return <ul role="list" aria-label={`Paper outcomes for batch ${batchId}`}
    className={cn("flex gap-1", fullWidth ? "sm:gap-2" : "flex-wrap")}>
    {papers.map(paper => {
      const { outcome, label } = paperStatuses[paper.status] ?? { outcome: "unfinished", label: "Status unavailable" };
      const description = `${paper.fileName} · ${label}`;
      return <li key={paper.id} title={description} className={cn("flex", fullWidth && "min-w-0 flex-1")}>
        <OutcomeSquare outcome={paperOutcomes[outcome]} fullWidth={fullWidth} />
        <span className="sr-only">{description}</span>
      </li>;
    })}
  </ul>;
}
