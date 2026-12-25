import type { AssessmentBundle } from "@/lib/jumpserve-assessment-bundle";

export type AssessmentClaimOutcome = AssessmentBundle["claims"][number]["outcome"];

export const skillClaimOutcomeLabel = {
  reproduced: "Reproduced",
  discrepant: "Discrepant",
  inconclusive: "Inconclusive",
  untested: "Untested",
} satisfies Record<AssessmentClaimOutcome, string>;
