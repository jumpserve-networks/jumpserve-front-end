import type { AssessmentBundle } from "./jumpserve-assessment-bundle.ts";

const dependencies = [
  { kind: "material", id: "file", label: "a supporting file or dataset" },
  { kind: "material", id: "archive", label: "the specified code archive and revision" },
  { kind: "material", id: "clarification", label: "a setup clarification" },
  { kind: "artifact", label: "the pinned artifact required by its protocol" },
  { kind: "tool", label: "a required tool" },
  { kind: "capability", label: "a compatible testbed" },
] as const;

type Dependency = typeof dependencies[number];
export type AssessmentDependency = { id: string; claim: string; requirement: string; finding?: string };

function dependencyFinding(dependency: Dependency) {
  return `The next planned comparison requires ${dependency.label}.` +
    (dependency.kind === "material" ? " Use Provide missing inputs to supply it for this claim." : "");
}

export function assessmentDependencyFinding(blocker: { kind: string; id?: string }) {
  const dependency = dependencies.find(entry => entry.kind === blocker.kind && (!("id" in entry) || entry.id === blocker.id));
  return dependency ? dependencyFinding(dependency) : undefined;
}

export function assessmentMissingDependencies(claims: AssessmentBundle["claims"]): AssessmentDependency[] {
  return claims.flatMap(claim => {
    if (claim.outcome !== "inconclusive" && claim.outcome !== "untested") return [];
    // Only the fixed prerequisite finding produced by hosted preflight holds a step.
    const paragraphs = claim.finding.trim().split(/\n\s*\n/);
    const dependency = dependencies.find(entry => paragraphs.includes(dependencyFinding(entry)));
    if (!dependency) return [];
    const finding = paragraphs.filter(text => text !== dependencyFinding(dependency)).join("\n\n");
    return [{ id: claim.id, claim: claim.claim, requirement: `This comparison requires ${dependency.label}.`,
      ...(finding && { finding }) }];
  });
}
