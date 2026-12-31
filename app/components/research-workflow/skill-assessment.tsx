import Link from "next/link";
import type { ReactNode } from "react";
import { Button } from "@/app/components/ui/button";
import { assessmentBreakdownSteps, type AssessmentBundle } from "@/lib/jumpserve-assessment-bundle";
import { EXPERIMENT_SETUP_TITLE } from "@/lib/paper-assessment-wizard";
import { paperDetailTree } from "@/lib/paper-detail-dependencies";
import { PAPER_BREAKDOWN_SECTIONS } from "@/lib/research-paper-breakdown";
import { researchAssessmentPath, researchAssessmentStepPath, researchSearchSuffix } from "@/lib/research-pathways";
import { AnnotatedPaper } from "./annotated-paper";
import { PaperAssessmentSteps } from "./paper-assessment-steps";
import { PaperDetailOutline } from "./paper-detail-outline";
import { PaperPdfSource } from "./paper-pdf-source";
import { groupExperimentRuns, SharedCommands, SkillExperimentOutline } from "./skill-assessment-experiments";
import { SkillAssessmentHeader } from "./skill-assessment-header";
import { SkillReproducibilitySummary, type MaterialsOwner } from "./skill-assessment-reproducibility";

type Wizard = NonNullable<AssessmentBundle["wizard"]>;
type Stage = "breakdown" | "implementation" | "execution" | "results";

function AssessmentOutline({ wizard, stage }: {
  wizard: Wizard;
  stage: Exclude<Stage, "results">;
}) {
  return <div className="space-y-5">{PAPER_BREAKDOWN_SECTIONS.map((section, index) => {
    const prefix = String(index + 1);
    const title = `${prefix}. ${section.title}`;
    const id = `skill-breakdown-${section.id}`;
    const isExperiment = section.id === "experiment";
    const nodes = paperDetailTree(assessmentBreakdownSteps(wizard.breakdown, section.id), prefix);
    const sourceSteps = nodes.length ? <PaperDetailOutline nodes={nodes}
      summaryLabel={item => item.title ?? "Details"}
      renderDetail={item => <>
        <p className="whitespace-pre-wrap">{item.description}</p>
        <p className="text-xs text-muted-foreground">PDF {item.pages.length === 1 ? "page" : "pages"} {item.pages.join(", ")}</p>
      </>} /> : <p className="text-sm text-muted-foreground">No paper breakdown steps were recorded for this section.</p>;
    const content = <>
      {sourceSteps}
      {isExperiment ? <SkillExperimentOutline
        experiments={wizard.experiments} prefix={prefix} sourceCount={nodes.length} stage={stage}
      /> : null}
    </>;
    return <details key={section.id} open={stage === "breakdown" || isExperiment}>
      <summary id={id} className="cursor-pointer font-semibold">{title}</summary>
      <div className="space-y-3 pt-3">{content}</div>
    </details>;
  })}</div>;
}

function PaperBreakdown({ claims, wizard, pdfHref }: Pick<AssessmentBundle, "claims" | "wizard"> & { pdfHref?: string }) {
  return <section className="max-w-5xl space-y-6" aria-labelledby="skill-breakdown">
    <h2 id="skill-breakdown" className="text-lg font-semibold">Paper Breakdown</h2>
    {wizard ? <AssessmentOutline wizard={wizard} stage="breakdown" /> : null}
    <details open className="space-y-3">
      <summary className="cursor-pointer font-semibold">Claims and decision rules</summary>
      {claims.map(claim => <details open key={claim.id} id={`claim-${claim.id}`} className="scroll-mt-24 space-y-1 border-t py-3">
        <summary className="cursor-pointer whitespace-pre-wrap"><span className="mr-2 text-sm font-medium">{claim.id}</span> {claim.claim}</summary>
        {pdfHref ? <a className="text-xs text-primary underline underline-offset-4" href={`#pdf-claim-${claim.id}`}>PDF page {claim.page}</a>
          : <p className="text-xs text-muted-foreground">PDF page {claim.page}</p>}
        <p className="text-sm whitespace-pre-wrap"><strong>Criterion</strong> {claim.criterion}</p>
      </details>)}
    </details>
  </section>;
}

function ExperimentPlan({ methods, wizard, stage }: Pick<AssessmentBundle, "methods" | "wizard"> & {
  stage: "implementation" | "execution";
}) {
  const setup = stage === "execution";
  const savedMethods = setup ? methods.filter(method => method.commands) : methods;
  return <section className="max-w-5xl space-y-5" aria-labelledby="skill-plan">
    <h2 id="skill-plan" className="text-lg font-semibold">{setup ? EXPERIMENT_SETUP_TITLE : "Experiment Steps"}</h2>
    {wizard ? <AssessmentOutline wizard={wizard} stage={stage} /> : null}
    {savedMethods.length ? <details open className="space-y-3">
      <summary className="cursor-pointer font-semibold">{wizard ? "Recorded methods" : "Experiment methods"}</summary>
      {savedMethods.map((method, index) => <details open key={index} className="space-y-2 border-t py-3">
        <summary className="cursor-pointer font-medium">{method.title}</summary>
        <p className="whitespace-pre-wrap">{method.procedure}</p>
        {setup && method.commands ? <SharedCommands label="Commands" commands={method.commands} /> : null}
      </details>)}
    </details> : null}
    {!wizard && savedMethods.length === 0 ? <p>{setup
      ? "Shared commands are unavailable for this assessment."
      : "Experiment steps are unavailable for this assessment."}</p> : null}
  </section>;
}

function ExperimentResults({ summary, claims, runs, limitations, limitation_summaries, wizard, materialsOwner, pdfHref }: Pick<AssessmentBundle,
  "summary" | "claims" | "runs" | "limitations" | "limitation_summaries" | "wizard"> & { materialsOwner?: MaterialsOwner; pdfHref?: string }) {
  const experiments = wizard?.experiments ?? [];
  const { byExperiment, unassigned } = groupExperimentRuns(experiments, runs);
  return <section className="max-w-5xl space-y-6" aria-labelledby="skill-results">
    <h2 id="skill-results" className="text-lg font-semibold">Experiment Results</h2>
    <SkillReproducibilitySummary summary={summary} claims={claims} runs={runs} limitations={limitations}
      limitationSummaries={limitation_summaries} experiments={experiments} byExperiment={byExperiment} unassigned={unassigned} materialsOwner={materialsOwner}>
      {pdfHref ? <PaperPdfSource key={pdfHref} sourceHref={pdfHref}>
        <AnnotatedPaper pdfHref={pdfHref} annotations={claims.map(claim => ({
          ...claim,
          runIds: runs.filter(run => run.measurements.some(entry => entry.claim_id === claim.id)).map(run => run.id),
        }))} />
      </PaperPdfSource> : null}
    </SkillReproducibilitySummary>
  </section>;
}

export function SkillAssessment({ bundle, assessmentId, current, query, pdfReady = true, chatInitiallyOpen, materialsOwner, ownerContent }: {
  bundle: AssessmentBundle; assessmentId: string; current: Stage; query: Record<string, string | string[] | undefined>; pdfReady?: boolean; chatInitiallyOpen?: boolean;
  materialsOwner?: MaterialsOwner;
  ownerContent?: ReactNode;
}) {
  const { paper, claims, methods, wizard, summary, runs, limitations, limitation_summaries } = bundle;
  const path = researchAssessmentPath(assessmentId);
  const pdfHref = paper.pdf_copy && pdfReady ? `${path}/paper` : undefined;
  const next = current === "breakdown" ? "implementation" : current === "implementation" ? "execution" : "results";
  return <article className="min-w-0 space-y-7 break-words">
    <PaperAssessmentSteps current={current} assessment implementation execution results path={path} suffix={researchSearchSuffix(query)} />
    <SkillAssessmentHeader paper={paper} assessmentId={assessmentId} step={current} chatInitiallyOpen={chatInitiallyOpen} pdfHref={pdfHref} />
    {ownerContent}
    {current === "breakdown" ? <>
      <PaperBreakdown claims={claims} wizard={wizard} pdfHref={pdfHref} />
      {pdfHref ? <PaperPdfSource sourceHref={pdfHref}>
        <AnnotatedPaper pdfHref={pdfHref} mode="claims" annotations={claims.map(claim => ({ ...claim, finding: "", runIds: [] }))} />
      </PaperPdfSource> : null}
    </> : null}
    {current === "implementation" || current === "execution" ? <ExperimentPlan methods={methods} wizard={wizard} stage={current} /> : null}
    {current === "results" ? <ExperimentResults summary={summary} claims={claims} runs={runs} limitations={limitations}
      limitation_summaries={limitation_summaries} wizard={wizard} materialsOwner={materialsOwner} pdfHref={pdfHref} /> : null}
    {current !== "results" ? <Button nativeButton={false} render={<Link href={researchAssessmentStepPath(assessmentId, next) + researchSearchSuffix(query)} />}>
      Continue
    </Button> : null}
  </article>;
}
