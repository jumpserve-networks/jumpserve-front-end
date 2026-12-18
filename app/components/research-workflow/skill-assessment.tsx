import Link from "next/link";
import type { MaterialsReceipt } from "@/lib/assessment-materials";
import { assessmentBreakdownSteps, type AssessmentBundle } from "@/lib/jumpserve-assessment-bundle";
import { EXPERIMENT_SETUP_TITLE } from "@/lib/paper-assessment-wizard";
import { paperDetailTree } from "@/lib/paper-detail-dependencies";
import { PAPER_BREAKDOWN_SECTIONS } from "@/lib/research-paper-breakdown";
import { researchAssessmentPath, researchAssessmentStepPath, researchSearchSuffix } from "@/lib/research-pathways";
import { PaperAssessmentSteps } from "./paper-assessment-steps";
import { PaperDetailOutline } from "./paper-detail-outline";
import { ClaimFindings, groupExperimentRuns, RunMeasurements, SharedCommands, SkillExperimentOutline, type ExperimentEvidence } from "./skill-assessment-experiments";
import { SkillAssessmentHeader } from "./skill-assessment-header";
import { SkillReproducibilitySummary, type MaterialsOwner } from "./skill-assessment-reproducibility";

type Wizard = NonNullable<AssessmentBundle["wizard"]>;
type Stage = "breakdown" | "implementation" | "execution" | "results";

function AssessmentOutline({ wizard, stage, evidence }: {
  wizard: Wizard;
  stage: Stage;
  evidence?: ExperimentEvidence;
}) {
  const isResults = stage === "results";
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
        experiments={wizard.experiments} prefix={prefix} sourceCount={nodes.length} stage={stage} evidence={evidence}
      /> : null}
    </>;
    return <details key={section.id} open={!isResults && (stage === "breakdown" || isExperiment)}>
      <summary id={id} className={`cursor-pointer font-semibold${isResults ? " text-lg" : ""}`}>{title}</summary>
      <div className="space-y-3 pt-3">{content}</div>
    </details>;
  })}</div>;
}

function PaperBreakdown({ claims, wizard }: Pick<AssessmentBundle, "claims" | "wizard">) {
  return <section className="max-w-5xl space-y-6" aria-labelledby="skill-breakdown">
    <h2 id="skill-breakdown" className="text-lg font-semibold">Paper Breakdown</h2>
    {wizard ? <AssessmentOutline wizard={wizard} stage="breakdown" /> : null}
    <details open className="space-y-3">
      <summary className="cursor-pointer font-semibold">Claims and decision rules</summary>
      {claims.map(claim => <details open key={claim.id} className="space-y-1 border-t py-3">
        <summary className="cursor-pointer whitespace-pre-wrap"><span className="mr-2 text-sm font-medium">{claim.id}</span> {claim.claim}</summary>
        <p className="text-xs text-muted-foreground">PDF page {claim.page}</p>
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

type AssessmentMaterialsProps = { materialsOwner?: MaterialsOwner; materialsReceipt?: MaterialsReceipt; resumedFrom?: string | null };

function ExperimentResults({ summary, claims, runs, limitations, limitation_summaries, wizard, materialsOwner, materialsReceipt, resumedFrom }: Pick<AssessmentBundle,
  "summary" | "claims" | "runs" | "limitations" | "limitation_summaries" | "wizard"> & AssessmentMaterialsProps) {
  const claimsById = new Map(claims.map(claim => [claim.id, claim]));
  const experiments = wizard?.experiments ?? [];
  const { byExperiment, unassigned } = groupExperimentRuns(experiments, runs);
  const experimentClaims = new Set(wizard?.experiments.flatMap(experiment => experiment.claim_ids));
  const otherClaims = claims.filter(claim => !experimentClaims.has(claim.id));
  return <section className="max-w-5xl space-y-6" aria-labelledby="skill-results">
    <h2 id="skill-results" className="text-lg font-semibold">Experiment Results</h2>
    <SkillReproducibilitySummary summary={summary} claims={claims} runs={runs} limitations={limitations}
      limitationSummaries={limitation_summaries} experiments={experiments} byExperiment={byExperiment} unassigned={unassigned} materialsOwner={materialsOwner} />
    {resumedFrom ? <Link className="inline-block text-sm text-primary underline underline-offset-4"
      href={researchAssessmentStepPath(resumedFrom, "results")}>View original assessment results</Link> : null}
    {materialsReceipt ? <details className="space-y-2 text-sm">
      <summary className="cursor-pointer font-medium">Supporting materials supplied for this run</summary>
      <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
        {materialsReceipt.repository ? <li>{materialsReceipt.snapshotReady ? "Code snapshot staged" : "Code reference"} · {materialsReceipt.repository.url}
          {materialsReceipt.repository.revision ? <> · <code>{materialsReceipt.repository.revision}</code></> : null}</li> : null}
        {materialsReceipt.fileName ? <li>File staged · {materialsReceipt.fileName}</li> : null}
        {materialsReceipt.clarificationProvided ? <li>Setup clarification supplied</li> : null}
      </ul>
    </details> : null}
    <div id="skill-results-evidence" tabIndex={-1} className="scroll-mt-24 space-y-6">
      {wizard ? <AssessmentOutline wizard={wizard} stage="results" evidence={{ claims: claimsById, byExperiment }} /> : null}
      {otherClaims.length ? <section className="space-y-3">
        <h3 className="font-semibold">Claim findings</h3>
        <ClaimFindings claims={otherClaims} />
      </section> : null}
      {unassigned.length || !wizard ? <section className="space-y-4">
        <h3 className="font-semibold">{wizard ? "Assessment-level measurements" : "Local measurements"}</h3>
        {wizard ? <p className="text-sm text-muted-foreground">These runs stay at assessment level because their saved claim references are insufficient to identify one experiment.</p> : null}
        {runs.length === 0 ? <p>No measurements were included in this assessment.</p> : null}
        {unassigned.map(run => <RunMeasurements key={run.id} run={run} claims={claimsById} />)}
      </section> : null}
    </div>
  </section>;
}

export function SkillAssessment({ bundle, assessmentId, current, query, pdfReady = true, chatInitiallyOpen, materialsOwner, materialsReceipt, resumedFrom }: {
  bundle: AssessmentBundle; assessmentId: string; current: Stage; query: Record<string, string | string[] | undefined>; pdfReady?: boolean; chatInitiallyOpen?: boolean;
} & AssessmentMaterialsProps) {
  const { paper, claims, methods, wizard, summary, runs, limitations, limitation_summaries } = bundle;
  const path = researchAssessmentPath(assessmentId);
  return <article className="min-w-0 space-y-7 break-words">
    <PaperAssessmentSteps current={current} assessment implementation execution results path={path} suffix={researchSearchSuffix(query)} />
    <SkillAssessmentHeader paper={paper} assessmentId={assessmentId} step={current} chatInitiallyOpen={chatInitiallyOpen}
      pdfHref={paper.pdf_copy && pdfReady ? `${path}/paper` : undefined} />
    {current === "breakdown" ? <PaperBreakdown claims={claims} wizard={wizard} /> : null}
    {current === "implementation" || current === "execution" ? <ExperimentPlan methods={methods} wizard={wizard} stage={current} /> : null}
    {current === "results" ? <ExperimentResults summary={summary} claims={claims} runs={runs} limitations={limitations}
      limitation_summaries={limitation_summaries} wizard={wizard}
      materialsOwner={materialsOwner} materialsReceipt={materialsReceipt} resumedFrom={resumedFrom} /> : null}
  </article>;
}
