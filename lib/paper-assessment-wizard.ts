export const EXPERIMENT_SETUP_TITLE = "Experiment Setup";

export const PAPER_ASSESSMENT_STEPS = [
  { id: "upload", title: "Paper Upload" },
  { id: "breakdown", title: "Paper Breakdown" },
  { id: "implementation", title: "Experiment Steps" },
  { id: "execution", title: EXPERIMENT_SETUP_TITLE },
  { id: "results", title: "Experiment Results" },
] as const;
export type PaperAssessmentStep = typeof PAPER_ASSESSMENT_STEPS[number]["id"];
export function parsePaperAssessmentStep(value: unknown): PaperAssessmentStep | undefined {
  if (value === "queue") return "execution";
  return PAPER_ASSESSMENT_STEPS.find(step => step.id === value)?.id;
}

export function parsePaperAssessmentStepNumber(value: string): PaperAssessmentStep | undefined {
  if (!/^[1-9]\d*$/.test(value)) return undefined;
  return PAPER_ASSESSMENT_STEPS[Number(value) - 1]?.id;
}

export function paperAssessmentStepPath(path: string, step: PaperAssessmentStep) {
  const number = PAPER_ASSESSMENT_STEPS.findIndex(item => item.id === step) + 1;
  return `${path}/step/${number}`;
}
