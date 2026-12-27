import type { AssessmentBundle } from "./jumpserve-assessment-bundle.ts";

const dependencies = [
  { kind: "material", id: "file", label: "a supporting file or dataset",
    title: "Data from the study", guidance: "Upload the measurements or files needed to check the paper’s results." },
  { kind: "material", id: "archive", label: "the specified code archive and revision",
    title: "Research code", guidance: "Share a link to the code and the exact version used in the paper, or upload a copy." },
  { kind: "material", id: "clarification", label: "a setup clarification",
    title: "Instructions for running the test", guidance: "Explain how the researchers set up or ran the test." },
  { kind: "artifact", label: "the pinned artifact required by its protocol",
    title: "A file from the researchers", guidance: "Share the exact file used in the experiment." },
  { kind: "tool", label: "a required tool",
    title: "Software needed to run the test", guidance: "JumpServe needs access to the software used for this test." },
  { kind: "capability", label: "a compatible testbed",
    title: "Test environment", guidance: "JumpServe needs a computer or network that can run this test." },
] as const;

type Dependency = typeof dependencies[number];
export type AssessmentDependency = {
  id: string;
  claim: string;
  title: string;
  guidance: string;
  summary?: string;
  finding?: string;
};

function dependencyFinding(dependency: Dependency) {
  return `The next planned comparison requires ${dependency.label}.` +
    (dependency.kind === "material" ? " Use Provide missing inputs to supply it for this claim." : "");
}

export function assessmentDependencyFinding(blocker: { kind: string; id?: string }) {
  const dependency = dependencies.find(entry => entry.kind === blocker.kind && (!("id" in entry) || entry.id === blocker.id));
  return dependency ? dependencyFinding(dependency) : undefined;
}

export function assessmentMissingDependencies({ claims, runs, wizard }: Pick<AssessmentBundle, "claims" | "runs" | "wizard">): AssessmentDependency[] {
  const measuredExperiments = new Set(runs.map(run => run.experiment_id));
  // A legacy run without an experiment ID cannot reliably identify which comparison was blocked.
  const summaries = measuredExperiments.has(undefined) ? [] : wizard?.experiments
    .filter(experiment => experiment.id && !measuredExperiments.has(experiment.id))
    .flatMap(experiment => experiment.claim_evidence ?? []) ?? [];
  return claims.flatMap(claim => {
    if (claim.outcome !== "inconclusive" && claim.outcome !== "untested") return [];
    // Only the fixed prerequisite finding produced by hosted preflight holds a step.
    const paragraphs = claim.finding.trim().split(/\n\s*\n/);
    const dependency = dependencies.find(entry => paragraphs.includes(dependencyFinding(entry)));
    if (!dependency) return [];
    const finding = paragraphs.filter(text => text !== dependencyFinding(dependency)).join("\n\n");
    const summary = summaries.find(entry => entry.claim_id === claim.id)?.summary;
    return [{ id: claim.id, claim: claim.claim, title: dependency.title, guidance: dependency.guidance,
      ...(summary && { summary }), ...(finding && { finding }) }];
  });
}
