"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button } from "@/app/components/ui/button";
import { Textarea } from "@/app/components/ui/textarea";
import type { PrimaryClaim } from "@/lib/assessment-primary-claims";
import { requireAccessToken } from "@/lib/browser-auth";
import type { WizardAnswer, WizardExperiment, WizardQuestion, WizardState } from "@/lib/hosted-assessment-wizard";
import { researchAssessmentStepPath } from "@/lib/research-pathways";
import { RESEARCH_WORKFLOW_MODULE_PATH } from "@/lib/test-modules";
import { campaignProgressText, type UploadedWorkerSummary } from "@/lib/uploaded-worker-summary";
import { AnnotatedPaper } from "./annotated-paper";
import { PaperPdfSource } from "./paper-pdf-source";

const wizardApi = `${RESEARCH_WORKFLOW_MODULE_PATH}/api/assessment-wizard`;
type WizardView = { state: WizardState; claims: PrimaryClaim[] };

export async function continueHostedWizard(assessmentId: string, ownerId: string, step: 2 | 3) {
  const token = await requireAccessToken("Sign in to continue your assessment.", ownerId);
  const response = await fetch(wizardApi, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: "continue", assessment_id: assessmentId, step }),
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json();
  if (!response.ok || result.status !== "accepted") throw new Error(result.error ?? "JumpServe could not confirm the next step.");
}

export function useHostedAssessmentWizard(assessmentId: string, ownerId: string, enabled: boolean, live: boolean) {
  const [view, setView] = useState<WizardView>({ state: { answers: {} }, claims: [] });
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let timer: number;
    async function read() {
      try {
        const token = await requireAccessToken("Sign in to view your assessment.", ownerId);
        if (controller.signal.aborted) return;
        const response = await fetch(`${wizardApi}?assessment_id=${assessmentId}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        });
        if (!response.ok) throw new Error("Assessment details are unavailable.");
        const next: WizardView = await response.json();
        if (!next.state?.answers || !Array.isArray(next.claims)) throw new Error("Assessment details are unavailable.");
        if (!controller.signal.aborted) {
          setView(current => ({ ...next, state: { ...next.state,
            answers: { ...current.state.answers, ...next.state.answers } } }));
          setUnavailable(false);
        }
      } catch {
        if (!controller.signal.aborted) setUnavailable(true);
      }
      if (live && !controller.signal.aborted) timer = window.setTimeout(read, 5000);
    }
    void read();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [assessmentId, ownerId, enabled, live]);

  return { ...view, unavailable, saveAnswer: (id: string, answer: WizardAnswer) => {
    setView(current => ({ ...current, state: { ...current.state, answers: { ...current.state.answers, [id]: answer } } }));
  } };
}

function QuestionChat({ assessmentId, ownerId, question, answer, closed, onAnswer }: {
  assessmentId: string;
  ownerId: string;
  question: WizardQuestion;
  answer?: WizardAnswer;
  closed?: boolean;
  onAnswer: (id: string, answer: WizardAnswer) => void;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);

  async function save(value: string | null) {
    if (submitting.current || answer || closed || value === "") return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const token = await requireAccessToken("Sign in to reply to JumpServe.", ownerId);
      const response = await fetch(wizardApi, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ assessment_id: assessmentId, question_id: question.id, text: value }),
        signal: AbortSignal.timeout(15_000),
      });
      const result = await response.json();
      if (!response.ok || !result.answer) throw new Error(result.error ?? "JumpServe could not save your reply.");
      onAnswer(question.id, result.answer);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "JumpServe could not save your reply.");
    } finally {
      setBusy(false);
      submitting.current = false;
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void save(text.trim());
  }

  const link = "text-primary underline underline-offset-4";
  return <section aria-labelledby={`${id}-question`} className="space-y-3 border-b pb-4 last:border-0">
    <div role="log" className="space-y-2">
      <div className="max-w-2xl space-y-2 rounded-2xl rounded-tl-sm bg-muted/70 p-4 text-sm">
        <h4 className="font-semibold" id={`${id}-question`}>{question.prompt}</h4>
        <p>{question.why}</p>
        {question.claim_ids.length || question.experiment_ids.length ? <ul className="flex flex-wrap gap-x-4 gap-y-1">
          {question.claim_ids.map(claim => <li key={`claim-${claim}`}>
            {question.step === 2 ? <a className={link} href={`#claim-${claim}`}>Claim {claim}</a>
              : <Link className={link} href={`${researchAssessmentStepPath(assessmentId, "breakdown")}#claim-${claim}`}>Claim {claim}</Link>}
          </li>)}
          {question.experiment_ids.map(experiment => <li key={`experiment-${experiment}`}>
            <Link className={link} href={`${researchAssessmentStepPath(assessmentId, "implementation")}#experiment-${experiment}`}>
              Experiment {experiment}
            </Link>
          </li>)}
        </ul> : null}
      </div>
      {answer ? <p className="ml-auto w-fit max-w-[90%] whitespace-pre-wrap break-words rounded-2xl rounded-tr-sm bg-primary/10 p-4 text-sm">
        {answer.text ?? "I can’t provide this information."}
      </p> : null}
    </div>
    {answer ? <p className="text-sm text-muted-foreground">Reply saved.</p>
      : closed ? <p className="text-sm text-muted-foreground">This information was unavailable during the assessment.</p>
      : <form onSubmit={submit} className="space-y-2">
        <label htmlFor={`${id}-reply`} className="sr-only">Reply to {question.prompt}</label>
        <Textarea id={`${id}-reply`} rows={2} value={text} maxLength={2000} disabled={busy}
          placeholder="Write your reply…" onChange={event => setText(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }} />
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm" disabled={busy || !text.trim()}>{busy ? "Saving…" : "Send reply"}</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void save(null)}>I can’t provide this</Button>
        </div>
      </form>}
  </section>;
}

export function HostedWizardQuestions({ assessmentId, ownerId, step, wizard, closed }: {
  assessmentId: string;
  ownerId: string;
  step: WizardQuestion["step"];
  wizard: ReturnType<typeof useHostedAssessmentWizard>;
  closed?: boolean;
}) {
  const questions = Object.values(wizard.state.questions ?? {}).filter(question => question.step === step);
  return questions.length ? <section id="assessment-questions" aria-label="Questions from JumpServe" className="scroll-mt-24 space-y-4">
    <h3 className="font-semibold">Questions from JumpServe</h3>
    {questions.map(question => <QuestionChat key={question.id} assessmentId={assessmentId} ownerId={ownerId}
      question={question} answer={wizard.state.answers[question.id]} closed={closed} onAnswer={wizard.saveAnswer} />)}
  </section> : null;
}

export function SavedHostedWizardQuestions(props: { assessmentId: string; ownerId: string; step: WizardQuestion["step"] }) {
  const wizard = useHostedAssessmentWizard(props.assessmentId, props.ownerId, true, false);
  return <HostedWizardQuestions {...props} wizard={wizard} closed />;
}

export function AssessmentPaperPreview({ pdfHref, claims }: { pdfHref: string; claims: PrimaryClaim[] }) {
  return <PaperPdfSource sourceHref={pdfHref}>
    <AnnotatedPaper pdfHref={pdfHref} mode="claims" annotations={claims.map(claim => ({
      ...claim, outcome: "untested", finding: claim.scope, runIds: [],
    }))} />
  </PaperPdfSource>;
}

export function HostedExperimentPlan({ assessmentId, experiments, activity, summary, running }: {
  assessmentId: string;
  experiments: WizardExperiment[];
  activity?: WizardState["activity"];
  summary?: UploadedWorkerSummary;
  running: boolean;
}) {
  const environments = { aws: "Live AWS test", worker: "Worker testbed", archive: "Archive replay" };
  const statuses = { queued: "Queued", running: "Running", waiting_for_input: "Waiting for your reply",
    finished: "Worker finished", skipped: "Skipped by the worker" };
  return <section aria-label={running ? "Experiment activity" : "Experiment plan"} className="space-y-4">
    <h2 className="text-lg font-semibold">{running ? "Experiment activity" : "Experiment plan"}</h2>
    {experiments.map((experiment, index) => {
      const campaign = summary?.campaigns.find(entry => entry.experiment === index + 1);
      const state = activity?.[experiment.id];
      const progress = state === "waiting_for_input" ? statuses[state]
        : campaign ? campaignProgressText(campaign) : state ? statuses[state] : "Waiting for an experiment update.";
      return <article key={experiment.id} id={`experiment-${experiment.id}`} className="scroll-mt-24 space-y-2 border-b pb-4">
        <h3 className="font-semibold">{experiment.title}</h3>
        <p className="text-sm text-muted-foreground">{environments[experiment.environment]}</p>
        {running ? <p className="text-sm">{progress}</p> : null}
        <p className="whitespace-pre-wrap text-sm">{experiment.procedure}</p>
        <p className="whitespace-pre-wrap text-sm"><strong>Decision rule</strong> {experiment.decision_rule}</p>
        <ul className="flex flex-wrap gap-3 text-sm">
          {experiment.claim_ids.map(id => <li key={id}><Link className="text-primary underline underline-offset-4"
            href={`${researchAssessmentStepPath(assessmentId, "breakdown")}#claim-${id}`}>Claim {id}</Link></li>)}
        </ul>
      </article>;
    })}
  </section>;
}
