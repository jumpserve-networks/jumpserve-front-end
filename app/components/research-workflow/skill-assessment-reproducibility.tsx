import type { AssessmentBundle } from "@/lib/jumpserve-assessment-bundle";
import { AssessmentMaterialsDrawer } from "./assessment-materials-drawer";
import { ClaimFindings, skillClaimOutcomeLabel, skillExperimentHeadingId, type ExperimentEvidence } from "./skill-assessment-experiments";

type Claim = AssessmentBundle["claims"][number];
type Experiment = NonNullable<AssessmentBundle["wizard"]>["experiments"][number];
export type MaterialsOwner = { ownerId: string; assessmentId: string };

const outcomes = [
  { id: "reproduced" },
  { id: "discrepant", reason: "Comparisons disagreed with the paper" },
  { id: "inconclusive", reason: "Evidence was insufficient for a conclusion" },
  { id: "untested", reason: "Claims remained untested" },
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

function ClaimLimitations({ reason, claims, experiments, materialsOwner }: {
  reason: string; claims: Claim[]; experiments: Experiment[]; materialsOwner?: MaterialsOwner;
}) {
  const claimsById = new Map(claims.map(claim => [claim.id, claim]));
  const linked = new Set<string>();
  const groups = experiments.flatMap((experiment, index) => {
    const findings = experiment.claim_ids.flatMap(id => {
      const claim = claimsById.get(id);
      if (!claim) return [];
      linked.add(id);
      return [claim];
    });
    return findings.length ? [{ experiment, index, findings }] : [];
  });
  const unlinked = claims.filter(claim => !linked.has(claim.id));

  return <details>
    <summary className={disclosure}>{reason} · {claims.length} {claims.length === 1 ? "claim" : "claims"}</summary>
    <div className="space-y-2 border-l pb-2 pl-4">
      {groups.map(({ experiment, index, findings }) => <details key={skillExperimentHeadingId(index)}>
        <summary className={disclosure}>{experiment.title}</summary>
        <div className="space-y-2 border-l py-2 pl-4">
          <ClaimFindings claims={findings} />
          <div className="flex flex-wrap items-center gap-3">
            {materialsOwner ? <AssessmentMaterialsDrawer {...materialsOwner} title={experiment.title}
              claims={findings.map(({ id, claim }) => ({ id, claim }))} /> : null}
            <a className="text-sm text-primary underline underline-offset-4" href={`#${skillExperimentHeadingId(index)}`}>
              View experiment evidence
            </a>
          </div>
        </div>
      </details>)}
      {unlinked.length ? <section aria-label="Claims without an experiment link" className="space-y-2 py-2">
        <p className="text-sm font-medium">Claims without an experiment link</p>
        <ClaimFindings claims={unlinked} />
        {materialsOwner ? <AssessmentMaterialsDrawer {...materialsOwner} title="Claims without an experiment link"
          claims={unlinked.map(({ id, claim }) => ({ id, claim }))} /> : null}
      </section> : null}
    </div>
  </details>;
}

export function SkillReproducibilitySummary({ summary, claims, limitations, experiments, byExperiment, materialsOwner }: {
  summary: string;
  claims: Claim[];
  limitations: string[];
  experiments: Experiment[];
  byExperiment: ExperimentEvidence["byExperiment"];
  materialsOwner?: MaterialsOwner;
}) {
  const claimsByOutcome: Record<Claim["outcome"], Claim[]> = { reproduced: [], discrepant: [], inconclusive: [], untested: [] };
  for (const claim of claims) claimsByOutcome[claim.outcome].push(claim);
  const { reproduced, discrepant, untested } = claimsByOutcome;
  const withoutLinkedRuns = experiments.flatMap((experiment, index) =>
    byExperiment.has(experiment) ? [] : [{ experiment, index }]);

  return <section className="content-panel space-y-4 rounded-lg border p-4 sm:p-5" aria-labelledby="skill-reproducibility-summary">
    <div className="space-y-1">
      <h3 id="skill-reproducibility-summary" className="font-semibold">Reproducibility summary</h3>
      <p className="text-sm">{verdict(claims.length, reproduced.length, discrepant.length, untested.length)}</p>
    </div>
    <dl aria-label="Recorded claim outcomes" className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-4">
      {outcomes.map(({ id }) => <div key={id} className="flex items-baseline gap-2">
        <dt className="order-2 text-muted-foreground">{skillClaimOutcomeLabel[id]}</dt>
        <dd className="font-semibold tabular-nums">{claimsByOutcome[id].length}</dd>
      </div>)}
    </dl>
    <p className="whitespace-pre-wrap text-sm">{summary}</p>
    {reproduced.length < claims.length || withoutLinkedRuns.length || limitations.length ? <div className="space-y-1 border-t pt-3">
      <h4 className="font-medium">Limitations and discrepancies</h4>
      {outcomes.map(outcome => "reason" in outcome && claimsByOutcome[outcome.id].length
        ? <ClaimLimitations key={outcome.id} reason={outcome.reason} claims={claimsByOutcome[outcome.id]} experiments={experiments}
          materialsOwner={outcome.id === "discrepant" ? undefined : materialsOwner} />
        : null)}
      {withoutLinkedRuns.length ? <details>
        <summary className={disclosure}>Planned experiments without linked measurements · {withoutLinkedRuns.length}</summary>
        <ul className="space-y-2 border-l pb-2 pl-4 text-sm">
          {withoutLinkedRuns.map(({ experiment, index }) => <li key={skillExperimentHeadingId(index)}>
            <a className="text-primary underline underline-offset-4" href={`#${skillExperimentHeadingId(index)}`}>{experiment.title}</a>
          </li>)}
        </ul>
      </details> : null}
      {limitations.length ? <details>
        <summary className={disclosure}>Assessment-wide limitations · {limitations.length}</summary>
        <ul className="list-disc space-y-2 pb-2 pl-5 text-sm">
          {limitations.map((limitation, index) => <li key={index} className="whitespace-pre-wrap">{limitation}</li>)}
        </ul>
      </details> : null}
    </div> : null}
  </section>;
}
