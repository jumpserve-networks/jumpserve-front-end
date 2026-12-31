import { checkAssessmentText } from "./jumpserve-assessment-bundle";

export const MAX_WIZARD_QUESTIONS = 24;
export const MAX_WIZARD_ANSWER = 2_000;
export const WIZARD_REPLY_LIMIT = 14_000;
export const WIZARD_SNAPSHOT_LIMIT = 400_000;

export type WizardQuestion = {
  id: string;
  step: 2 | 3 | 4;
  prompt: string;
  why: string;
  claim_ids: string[];
  experiment_ids: string[];
};
export type WizardOverview = { text: string; pages: number[] };
export type WizardExperiment = {
  id: string;
  title: string;
  claim_ids: string[];
  procedure: string;
  decision_rule: string;
  environment: "aws" | "worker" | "archive";
};
export type WizardAnswer = { text: string | null; answered_at: string };
const experimentStates = ["queued", "running", "waiting_for_input", "finished", "skipped"] as const;
export type WizardExperimentStatus = typeof experimentStates[number];
export type WizardSnapshot = {
  overview?: WizardOverview;
  experiments?: WizardExperiment[];
  questions?: Record<string, WizardQuestion>;
  activity?: Record<string, WizardExperimentStatus>;
};
export type WizardState = WizardSnapshot & { answers: Record<string, WizardAnswer> };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isWizardId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(value);
}

function safeText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > max) return null;
  try { checkAssessmentText(text); } catch { return null; }
  return text;
}

export function parseWizardAnswer(value: unknown) {
  return value === null ? null : safeText(value, MAX_WIZARD_ANSWER) ?? undefined;
}

function ids(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 100 && value.every(isWizardId) && new Set(value).size === value.length;
}

function parseQuestion(value: unknown): WizardQuestion | null {
  if (!record(value)) return null;
  const { id, step, claim_ids, experiment_ids } = value;
  const prompt = safeText(value.prompt, 600), why = safeText(value.why, 900);
  if (!isWizardId(id) || (step !== 2 && step !== 3 && step !== 4) || !prompt || !why ||
      !ids(claim_ids) || !ids(experiment_ids)) return null;
  return { id, step, prompt, why, claim_ids, experiment_ids };
}

function parseOverview(value: unknown): WizardOverview | null {
  if (!record(value)) return null;
  const text = safeText(value.text, 4000), pages = value.pages;
  if (!text || !Array.isArray(pages) || !pages.length || pages.length > 30 ||
      !pages.every(page => Number.isInteger(page) && page >= 1 && page <= 10000)) return null;
  return { text, pages: [...new Set<number>(pages)] };
}

function parseExperiment(value: unknown): WizardExperiment | null {
  if (!record(value)) return null;
  const { id, claim_ids, environment } = value;
  const title = safeText(value.title, 200);
  const procedure = safeText(value.procedure, 2000);
  const decision_rule = safeText(value.decision_rule, 2000);
  if (!isWizardId(id) || !ids(claim_ids) || !claim_ids.length || !title || !procedure || !decision_rule ||
      (environment !== "aws" && environment !== "worker" && environment !== "archive")) return null;
  return { id, title, claim_ids, procedure, decision_rule, environment };
}

function parseActivity(value: unknown) {
  if (!record(value) || Object.keys(value).length > 60) return null;
  const entries: Array<[string, WizardExperimentStatus]> = [];
  for (const [id, state] of Object.entries(value)) {
    const status = experimentStates.find(candidate => candidate === state);
    if (!isWizardId(id) || !status) return null;
    entries.push([id, status]);
  }
  return Object.fromEntries(entries);
}

export function parseWizardDraft(value: unknown): WizardSnapshot | null {
  if (!record(value) || !Array.isArray(value.questions) || value.questions.length > MAX_WIZARD_QUESTIONS) return null;
  const questions = value.questions.map(parseQuestion);
  if (!questions.every(question => question !== null) ||
      new Set(questions.map(question => question.id)).size !== questions.length) return null;
  const overview = parseOverview(value.overview);
  const activity = parseActivity(value.activity);
  return { ...(overview && { overview }), ...(activity && { activity }),
    questions: Object.fromEntries(questions.map(question => [question.id, question])) };
}

export function parseWizardSnapshot(value: unknown): WizardSnapshot | null {
  if (!record(value) || Object.keys(value).some(key => !["overview", "experiments", "questions", "activity"].includes(key))) return null;
  const snapshot: WizardSnapshot = {};
  if (value.questions !== undefined) {
    if (!record(value.questions)) return null;
    const questions = parseWizardDraft({ questions: Object.values(value.questions) })?.questions;
    if (!questions || Object.keys(value.questions).some(id => !Object.hasOwn(questions, id))) return null;
    snapshot.questions = questions;
  }
  if (value.overview !== undefined) {
    const overview = parseOverview(value.overview);
    if (!overview) return null;
    snapshot.overview = overview;
  }
  if (value.activity !== undefined) {
    const activity = parseActivity(value.activity);
    if (!activity) return null;
    snapshot.activity = activity;
  }
  if (value.experiments !== undefined) {
    if (!Array.isArray(value.experiments) || value.experiments.length > 60) return null;
    const experiments = value.experiments.map(parseExperiment);
    if (!experiments.every(experiment => experiment !== null) ||
        new Set(experiments.map(experiment => experiment.id)).size !== experiments.length) return null;
    snapshot.experiments = experiments;
  }
  return snapshot;
}

export function parseWizardState(value: unknown): WizardState {
  if (!record(value)) return { answers: {} };
  const { answers, ...snapshot } = value;
  const parsed = parseWizardSnapshot(snapshot);
  if (!parsed || !record(answers)) return { answers: {} };
  const entries: Array<[string, WizardAnswer]> = [];
  for (const [id, answer] of Object.entries(answers)) {
    if (!parsed.questions || !Object.hasOwn(parsed.questions, id) || !record(answer)) continue;
    const text = parseWizardAnswer(answer.text);
    if (text !== undefined && typeof answer.answered_at === "string" && Number.isFinite(Date.parse(answer.answered_at))) {
      entries.push([id, { text, answered_at: answer.answered_at }]);
    }
  }
  return { ...parsed, answers: Object.fromEntries(entries) };
}

export function projectWizardExperiments(value: unknown): WizardExperiment[] | null {
  if (!Array.isArray(value) || value.length > 60) return null;
  const experiments = value.map((item, index) => record(item) ? parseExperiment({
    id: item.id,
    title: safeText(item.title, 200) ?? `Experiment ${index + 1}`,
    claim_ids: item.claim_ids,
    procedure: safeText(typeof item.procedure === "string" ? item.procedure.slice(0, 2000) : null, 2000) ??
      "The experiment uses the procedure recorded in the frozen protocol.",
    decision_rule: safeText(typeof item.decision_rule === "string" ? item.decision_rule.slice(0, 2000) : null, 2000) ??
      "Use the decision rules listed with the linked claims.",
    environment: item.aws_testbed ? "aws" : item.mode === "replay" ? "archive" : "worker",
  }) : null);
  return experiments.every(experiment => experiment !== null) ? experiments : null;
}
