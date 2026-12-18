import type { ReactNode } from "react";
import type { AssessmentBundle } from "@/lib/jumpserve-assessment-bundle";
import { AssessmentMaterialsDrawer } from "./assessment-materials-drawer";
import { recordedRunTimeLabel, skillClaimOutcomeLabel, skillExperimentHeadingId, skillRunHeadingId, type ExperimentEvidence } from "./skill-assessment-experiments";

type Claim = AssessmentBundle["claims"][number];
type Experiment = NonNullable<AssessmentBundle["wizard"]>["experiments"][number];
type Run = AssessmentBundle["runs"][number];
export type MaterialsOwner = { ownerId: string; assessmentId: string };

const outcomes = [
  { id: "reproduced", color: "text-success" },
  { id: "discrepant", color: "text-destructive" },
  { id: "inconclusive", color: "text-warning" },
  { id: "untested", color: "text-muted-foreground" },
] as const;

function verdict(total: number, reproduced: number, discrepant: number, untested: number) {
  if (!total) return "The saved assessment has no recorded claim outcomes.";
  if (reproduced === total) return "All recorded claims were reproduced under the tested conditions.";
  if (reproduced) return "The assessment reproduced some of the recorded claims.";
  if (untested === total) return "All recorded claims remain untested.";
  if (discrepant === total) return "The recorded comparisons disagreed with the paper on every claim.";
  return "Reproduction remains unconfirmed for the recorded claims.";
}

const disclosure = "cursor-pointer rounded-sm py-2 text-sm font-medium marker:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring";
const resultLink = "rounded-sm text-primary underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring";
const experimentColumns = "grid sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] sm:gap-5";

const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
const followUpLanguage = /\b(?:requir(?:e|es|ed)|need(?:s|ed)?|unavailable|missing|not (?:available|supplied|provided|recorded)|could not [\w-]+)\b/iu;
const evidenceWordLimit = 15;
const limitationWordLimit = 20;
const nextStepVerbs = "ask|collect|compare|confirm|document|get|measure|obtain|provide|record|repeat|request|rerun|run|share|test|use|verify";
const nextStep = new RegExp(`^(?:${nextStepVerbs})\\b`, "iu");
const stepAfterSemicolon = new RegExp(`;\\s+(?=(?:${nextStepVerbs})\\b)`, "iu");
const limitationLanguage = [
  [/\b(?:author[- ]provided|author) artifacts\b/giu, "files from the authors"],
  [/\bnetwork topology\b/giu, "network layout"],
  [/\bworkload traces\b/giu, "records of what was run"],
  [/\b(?:experimental|testbed) configuration\b/giu, "test settings"],
  [/\btestbed\b/giu, "test setup"],
  [/\b(?:raw|underlying) datasets?\b/giu, "original data"],
  [/\badditional repetitions\b/giu, "more test runs"],
  [/\bprior to\b/giu, "before"],
  [/^obtain\b/iu, "Get"],
] as const;

function words(text: string) {
  return text.match(/\S+/gu) ?? [];
}

function legacyLimitationBullets(note: string) {
  const brief = Array.from(sentences.segment(note)).flatMap(({ segment }) => segment.split(stepAfterSemicolon))
    .map(text => limitationLanguage.reduce((value, [pattern, wording]) => value.replace(pattern, wording), text.trim())
      .replace(/^\p{Ll}/u, first => first.toUpperCase())
      .replace(/([\p{L}\p{N}])$/u, "$1."))
    .filter(text => text && words(text).length <= limitationWordLimit);
  const actionable = brief.filter(text => nextStep.test(text) || followUpLanguage.test(text));
  return actionable.length ? actionable : brief.slice(0, 1);
}

function AssessmentLimitations({ limitations, summaries }: { limitations: string[]; summaries?: string[] }) {
  const bullets = summaries ?? limitations.flatMap(legacyLimitationBullets);
  const showOriginal = bullets.length !== limitations.length || limitations.some((note, index) => note !== bullets[index]);
  return <details>
    <summary className={disclosure}>Assessment-wide limitations · {bullets.length || limitations.length}</summary>
    {bullets.length ? <ul className="list-disc space-y-2 pb-2 pl-5 text-sm">
      {bullets.map((bullet, index) => <li key={index}>{bullet}</li>)}
    </ul> : null}
    {showOriginal ? <details className="ml-5">
      <summary className={disclosure}>Read the original limitation notes</summary>
      <div className="space-y-2 pb-2 text-sm text-muted-foreground">
        {limitations.map((note, index) => <p key={index} className="whitespace-pre-wrap">{note}</p>)}
      </div>
    </details> : null}
  </details>;
}

function completionNotes(claimIds: string[], openClaims: Map<string, Claim>, waitingExperiments?: Map<string, string[]>) {
  const notes = new Set<string>();
  for (const id of claimIds) {
    const claim = openClaims.get(id);
    if (!claim) continue;
    const prerequisites = waitingExperiments?.get(id);
    if (prerequisites?.length) {
      for (const item of prerequisites) notes.add(item);
      continue;
    }
    const finding = Array.from(sentences.segment(claim.finding), item => item.segment.trim());
    const requirement = finding.findLast(sentence => followUpLanguage.test(sentence));
    if (requirement) notes.add(requirement);
  }
  return [...notes];
}

function ExperimentSummaryRow({ title, href, detail, notes, noteLabel, emptyNote = "No additional requirements were recorded." }: {
  title: string; href: string; detail?: string; notes: string[]; noteLabel?: string; emptyNote?: string;
}) {
  return <li className={`${experimentColumns} gap-y-1.5 py-3`}>
    <div className="min-w-0 space-y-0.5">
      <a className={`font-medium ${resultLink}`} href={href}>{title}</a>
      {detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null}
    </div>
    <div className="min-w-0 space-y-1 text-muted-foreground">
      {noteLabel ? <p className="text-xs font-medium">{noteLabel}</p> : null}
      {notes.length > 1 ? <ul className="list-disc space-y-1 pl-4">
        {notes.map(note => <li key={note}>{note}</li>)}
      </ul> : <p>{notes[0] ?? emptyNote}</p>}
    </div>
  </li>;
}

function ExperimentSummaryTable({ id, title, noteHeading, caption, children }: {
  id: string; title: string; noteHeading: string; caption?: string; children: ReactNode;
}) {
  return <section className="border-t pt-3" aria-labelledby={id}>
    <div className={`${experimentColumns} items-baseline gap-y-1 text-lg font-semibold`}>
      <h4 id={id}>{title}</h4>
      <h4>{noteHeading}</h4>
    </div>
    {caption ? <p className="mt-1 text-xs text-muted-foreground">{caption}</p> : null}
    <ul className="mt-2 divide-y text-sm">{children}</ul>
  </section>;
}

function recordedPrerequisites(experiment: Experiment) {
  return [...new Set(experiment.prerequisites.map(text => text.trim()).filter(Boolean))];
}

function unrunNotes(experiment: Experiment, openClaims: Map<string, Claim>) {
  const prerequisites = recordedPrerequisites(experiment);
  if (prerequisites.some(note => followUpLanguage.test(note))) return { notes: prerequisites };
  const findings = completionNotes(experiment.claim_ids, openClaims);
  if (findings.length) return { notes: findings, noteLabel: "Related claim finding" };
  return { notes: prerequisites, noteLabel: prerequisites.length ? "Recorded prerequisites" : undefined };
}

function briefFinding(finding: string, limit: number) {
  const excerpts = Array.from(sentences.segment(finding), item => item.segment.trim())
    .filter(sentence => sentence && words(sentence).length <= limit);
  return excerpts.findLast(sentence => followUpLanguage.test(sentence)) ?? excerpts[0];
}

function measurementSummary(measurements: Run["measurements"]) {
  if (!measurements.length) return "No measurements saved for this claim.";
  const comparisons = measurements.filter(measurement => measurement.paper_value !== null);
  if (!comparisons.length) return "No paper numbers were saved for comparison.";
  if (comparisons.length < measurements.length) return "Some measurements had no paper numbers for comparison.";
  if (comparisons.length === 1) {
    const { observed_value, paper_value, units } = comparisons[0];
    const observed = units === "count" ? String(observed_value) : `${observed_value} ${units}`;
    const summary = `Measured ${observed} versus ${paper_value} in the paper.`;
    return words(summary).length <= 11 ? summary : "Compared one measurement with the paper.";
  }
  return `Compared ${comparisons.length} measurements with the paper.`;
}

function evidenceBullet(title: string, reason: string) {
  const titleWords = words(title);
  const available = evidenceWordLimit - words(reason).length;
  const name = titleWords.slice(0, available).join(" ");
  const punctuation = titleWords.length > available ? "…" : /[.!?]$/u.test(name) ? "" : ".";
  return `${name}${punctuation} ${reason}`;
}

function ClaimLimitations({ id, claims, experiments, byExperiment, unassigned, materialsOwner }: {
  id: Claim["outcome"]; claims: Claim[]; experiments: Experiment[];
  byExperiment: ExperimentEvidence["byExperiment"]; unassigned: Run[]; materialsOwner?: MaterialsOwner;
}) {
  const indexedExperiments = experiments.map((experiment, index) => ({ experiment, index }));

  return <details>
    <summary className={disclosure}>{claims.length} {skillClaimOutcomeLabel[id].toLowerCase()} {claims.length === 1 ? "claim" : "claims"}</summary>
    <div id={`skill-results-${id}`} tabIndex={-1} className="scroll-mt-24 divide-y border-l pl-4">
      {claims.map(claim => {
        const title = claim.claim || claim.id;
        const headingId = `skill-result-claim-${claim.id}`;
        const claimExperiments = indexedExperiments.filter(({ experiment }) => experiment.claim_ids.includes(claim.id));
        const standaloneRuns = unassigned.flatMap(run => {
          const measurements = run.measurements.filter(measurement => measurement.claim_id === claim.id);
          return measurements.length ? [{ run, measurements }] : [];
        });
        const groupCount = claimExperiments.length + standaloneRuns.length;
        const finding = groupCount === 1 ? briefFinding(claim.finding, 11) : undefined;
        return <section key={claim.id} aria-labelledby={headingId} className="space-y-2 py-3 text-sm">
          <h4 id={headingId} className="font-medium">{title}</h4>
          <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
            {claimExperiments.map(({ experiment, index }) => {
              const target = skillExperimentHeadingId(index);
              const saved = experiment.claim_evidence?.find(item => item.claim_id === claim.id);
              const measurements = (byExperiment.get(experiment) ?? []).flatMap(run =>
                run.measurements.filter(measurement => measurement.claim_id === claim.id));
              const prerequisite = measurements.length ? undefined : recordedPrerequisites(experiment)
                .find(note => followUpLanguage.test(note) && words(note).length <= 11);
              const bullet = saved?.summary ?? evidenceBullet(experiment.title, prerequisite ?? finding ?? measurementSummary(measurements));
              return <li key={target}><a href={`#${target}`} title={experiment.title} className={resultLink}>{bullet}</a></li>;
            })}
            {standaloneRuns.map(({ run, measurements }) => <li key={run.id}>
              <a href={`#${skillRunHeadingId(run.id)}`} className={resultLink}>
                {evidenceBullet(`Run ${run.id}`, finding ?? measurementSummary(measurements))}
              </a>
            </li>)}
            {!groupCount ? <li>{briefFinding(claim.finding, evidenceWordLimit) ?? "No separate evidence was saved for this claim."}</li> : null}
          </ul>
          <details>
            <summary className={disclosure}>Read the full finding</summary>
            <p className="whitespace-pre-wrap">{claim.finding}</p>
          </details>
          {materialsOwner ? <AssessmentMaterialsDrawer {...materialsOwner} title={title} claims={[{ id: claim.id, claim: title }]} /> : null}
        </section>;
      })}
    </div>
  </details>;
}

export function SkillReproducibilitySummary({ summary, claims, runs, limitations, limitationSummaries, experiments, byExperiment, unassigned, materialsOwner }: {
  summary: string;
  claims: Claim[];
  runs: Run[];
  limitations: string[];
  limitationSummaries?: string[];
  experiments: Experiment[];
  byExperiment: ExperimentEvidence["byExperiment"];
  unassigned: Run[];
  materialsOwner?: MaterialsOwner;
}) {
  const claimsByOutcome: Record<Claim["outcome"], Claim[]> = { reproduced: [], discrepant: [], inconclusive: [], untested: [] };
  for (const claim of claims) claimsByOutcome[claim.outcome].push(claim);
  const { reproduced, discrepant, untested } = claimsByOutcome;
  const indexedExperiments = experiments.map((experiment, index) => ({ experiment, index }));
  const measuredExperiments = indexedExperiments.flatMap(({ experiment, index }) => {
    const linkedRuns = byExperiment.get(experiment);
    return linkedRuns?.length ? [{ experiment, index, linkedRuns }] : [];
  });
  const withoutLinkedRuns = indexedExperiments.filter(({ experiment }) => !byExperiment.has(experiment));
  const ambiguousRuns = unassigned.filter(run => !run.experiment_id && run.measurements.length);
  const unrunExperiments = withoutLinkedRuns.filter(({ experiment }) =>
    !ambiguousRuns.some(run => run.measurements.every(item => experiment.claim_ids.includes(item.claim_id))));
  const openClaims = new Map([...claimsByOutcome.inconclusive, ...untested].map(claim => [claim.id, claim]));
  const waitingExperiments = new Map<string, string[]>();
  for (const { experiment } of withoutLinkedRuns) {
    const prerequisites = recordedPrerequisites(experiment);
    for (const id of experiment.claim_ids) {
      if (openClaims.has(id)) waitingExperiments.set(id, [...waitingExperiments.get(id) ?? [], ...prerequisites]);
    }
  }
  const claimIds = new Set(claims.map(claim => claim.id));
  const measuredClaims = new Set(runs.flatMap(run => run.measurements
    .map(measurement => measurement.claim_id).filter(id => claimIds.has(id)))).size;
  const gaps = outcomes.flatMap(outcome => outcome.id !== "reproduced" && claimsByOutcome[outcome.id].length
    ? [{ ...outcome, claims: claimsByOutcome[outcome.id] }] : []);
  const narrative = summary.trim();
  const brief = narrative.length <= 480 ? narrative : narrative.match(/^[\s\S]{1,479}[.!?](?=\s|$)/u)?.[0];

  return <>
    <section className="content-panel space-y-4 rounded-lg border p-4 sm:p-5" aria-labelledby="skill-reproducibility-summary">
      <div className="space-y-1.5">
        <h3 id="skill-reproducibility-summary" className="font-semibold">Reproducibility summary</h3>
        <p className="text-lg font-semibold leading-snug">{verdict(claims.length, reproduced.length, discrepant.length, untested.length)}</p>
        {brief ? <p className="whitespace-pre-line text-sm text-muted-foreground">{brief}</p> : null}
        {brief !== narrative ? <details>
          <summary className={disclosure}>Read the full assessment summary</summary>
          <p className="whitespace-pre-wrap text-sm">{narrative}</p>
        </details> : null}
      </div>
      {claims.length ? <dl aria-label="Recorded claim outcomes"
        className="grid grid-cols-2 gap-x-5 gap-y-3 border-y py-3 text-sm sm:grid-cols-4">
        {outcomes.map(({ id, color }) => {
          const count = claimsByOutcome[id].length;
          const label = skillClaimOutcomeLabel[id];
          return <div key={id} className="relative flex flex-col">
            <dt className="order-2 text-muted-foreground">
              {id !== "reproduced" && count ? <a href={`#skill-results-${id}`}
                aria-label={`View ${count} ${label.toLowerCase()} ${count === 1 ? "claim" : "claims"}`}
                className="rounded-sm underline-offset-4 after:absolute after:inset-0 hover:underline focus-visible:outline-2 focus-visible:outline-ring">
                {label}
              </a> : label}
            </dt>
            <dd className={`text-2xl leading-tight font-semibold tabular-nums ${count ? color : ""}`}>{count}</dd>
          </div>;
        })}
      </dl> : null}
      {claims.length || runs.length ? <div className={`grid gap-4 ${gaps.length ? "sm:grid-cols-2 sm:gap-6" : ""}`}>
        <section className="min-w-0 space-y-2" aria-labelledby="skill-summary-successes">
          <h4 id="skill-summary-successes" className="text-sm font-semibold">What worked</h4>
          <p className="text-sm text-muted-foreground">{runs.length
            ? `${runs.length} measurement ${runs.length === 1 ? "run" : "runs"} recorded across ${measuredClaims} ${measuredClaims === 1 ? "claim" : "claims"}.`
            : "No measurement runs were recorded."}</p>
          {reproduced.length ? <ul className="list-disc space-y-1.5 pl-4 text-sm">
            {reproduced.slice(0, 2).map(claim => <li key={claim.id} className="marker:text-success">
              <p className="line-clamp-2 font-medium">{claim.claim || claim.id}</p>
              <p className="line-clamp-2 text-muted-foreground">{claim.finding}</p>
            </li>)}
          </ul> : null}
          {runs.length || reproduced.length ? <a className={`inline-block text-sm ${resultLink}`} href="#skill-results-evidence">View experiment results</a> : null}
        </section>
        {gaps.length ? <section className="min-w-0 space-y-2 border-t pt-3 sm:border-t-0 sm:border-l sm:pt-0 sm:pl-6"
          aria-labelledby="skill-summary-gaps">
          <h4 id="skill-summary-gaps" className="text-sm font-semibold">Discrepancies and open claims</h4>
          <ul className="space-y-2 text-sm">
            {gaps.map(({ id, claims: group }) => <li key={id} className="space-y-0.5">
              <a className={`font-medium ${resultLink}`} href={`#skill-results-${id}`}>
                {group.length} {skillClaimOutcomeLabel[id].toLowerCase()} {group.length === 1 ? "claim" : "claims"}
              </a>
              <p className="line-clamp-2 text-muted-foreground">{group[0].claim || group[0].finding}</p>
            </li>)}
          </ul>
        </section> : null}
      </div> : null}
      {runs.length ? <ExperimentSummaryTable id="skill-summary-measured" title="Experiments that ran"
        noteHeading="What would help complete each comparison"
        caption={runs.some(run => run.finished_at) ? "A run can contribute time to multiple claims. Overlapping runs count once within each total." : undefined}>
        {measuredExperiments.map(({ experiment, index, linkedRuns }) => <ExperimentSummaryRow key={skillExperimentHeadingId(index)}
          title={experiment.title} href={`#${skillExperimentHeadingId(index)}-title`}
          detail={[
            `${linkedRuns.length} measurement ${linkedRuns.length === 1 ? "run" : "runs"}`,
            experiment.execution_time_ms === undefined ? null : recordedRunTimeLabel(experiment.execution_time_ms),
          ].filter(Boolean).join(" · ")}
          notes={completionNotes(experiment.claim_ids, openClaims, waitingExperiments)} />)}
        {unassigned.map(run => <ExperimentSummaryRow key={skillRunHeadingId(run.id)}
          title={`Run ${run.id}`} href={`#${skillRunHeadingId(run.id)}`} detail="Assessment-level run"
          notes={completionNotes(run.measurements.map(item => item.claim_id), openClaims, waitingExperiments)} />)}
      </ExperimentSummaryTable> : null}
      {unrunExperiments.length ? <ExperimentSummaryTable id="skill-summary-unrun" title="Experiments that didn't run"
        noteHeading="Why they didn't run" caption="Planned experiments with no recorded run.">
        {unrunExperiments.map(({ experiment, index }) => <ExperimentSummaryRow key={skillExperimentHeadingId(index)}
          title={experiment.title} href={`#${skillExperimentHeadingId(index)}-title`} emptyNote="No reason was recorded."
          {...unrunNotes(experiment, openClaims)} />)}
      </ExperimentSummaryTable> : null}
    </section>
    {gaps.length || limitations.length ? <section className="space-y-1" aria-labelledby="skill-results-limitations">
      <h3 id="skill-results-limitations" className="font-medium">Limitations and discrepancies</h3>
      {gaps.map(({ id, claims: group }) => <ClaimLimitations key={id} id={id} claims={group} experiments={experiments}
        byExperiment={byExperiment} unassigned={unassigned}
        materialsOwner={id === "discrepant" ? undefined : materialsOwner} />)}
      {limitations.length ? <AssessmentLimitations limitations={limitations} summaries={limitationSummaries} /> : null}
    </section> : null}
  </>;
}
