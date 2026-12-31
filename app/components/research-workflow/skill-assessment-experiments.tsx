import type { AssessmentBundle } from "@/lib/jumpserve-assessment-bundle";
import { formatTrainingBatchDuration } from "@/lib/training-batch";
import { ExperimentScript } from "./experiment-script";

type Experiment = NonNullable<AssessmentBundle["wizard"]>["experiments"][number];
type Run = AssessmentBundle["runs"][number];

function skillExperimentHeadingId(index: number) {
  return `skill-experiment-${index}`;
}

export function groupExperimentRuns(experiments: Experiment[], runs: Run[]) {
  const byId = new Map(experiments.map(experiment => [experiment.id, experiment]));
  const byExperiment = new Map<Experiment, Run[]>();
  const unassigned: Run[] = [];
  for (const run of runs) {
    let experiment: Experiment | undefined;
    if (run.experiment_id) {
      experiment = byId.get(run.experiment_id);
    } else {
      const claims = [...new Set(run.measurements.map(measurement => measurement.claim_id))];
      const matches = experiments.filter(candidate => claims.every(id => candidate.claim_ids.includes(id)));
      if (claims.length && matches.length === 1) experiment = matches[0];
    }
    if (!experiment) {
      unassigned.push(run);
      continue;
    }
    const group = byExperiment.get(experiment);
    if (group) group.push(run);
    else byExperiment.set(experiment, [run]);
  }
  return { byExperiment, unassigned };
}

export function recordedRunTimeLabel(duration: number) {
  return `Recorded run time ${duration > 0 && duration < 1000 ? "<1 second" : formatTrainingBatchDuration(duration)}`;
}

export function SharedCommands({ label, commands }: { label: string; commands: string }) {
  return <details className="space-y-2">
    <summary className="cursor-pointer text-sm font-medium">{label}</summary>
    <pre tabIndex={0} aria-label={label} className="max-h-80 overflow-auto rounded bg-muted p-3 text-xs"><code>{commands}</code></pre>
  </details>;
}

function ExperimentResources({ experiment }: { experiment: Experiment }) {
  return <>
    {experiment.prerequisites.length ? <details open className="space-y-1 text-sm">
      <summary className="cursor-pointer font-medium">Prerequisites</summary>
      <ul className="list-disc space-y-1 pl-5">{experiment.prerequisites.map((item, index) => <li key={index}>{item}</li>)}</ul>
    </details> : null}
    {experiment.command_notes ? <p className="whitespace-pre-wrap text-sm text-muted-foreground">{experiment.command_notes}</p> : null}
    {experiment.scripts?.length ? <details open className="space-y-2">
      <summary className="cursor-pointer text-sm font-medium">Experiment scripts</summary>
      <p className="text-sm text-muted-foreground">Save each file at the path shown, relative to the experiment directory.</p>
      <ul className="space-y-2">{experiment.scripts.map(script => <li key={script.path}><ExperimentScript {...script} /></li>)}</ul>
    </details> : null}
    {experiment.setup ? <SharedCommands label="Setup commands" commands={experiment.setup} /> : null}
  </>;
}

export function SkillExperimentOutline({ experiments, prefix, sourceCount, stage }: {
  experiments: Experiment[];
  prefix: string;
  sourceCount: number;
  stage: "breakdown" | "implementation" | "execution";
}) {
  const showCommands = stage === "execution";
  return <ol role="list" aria-label="Planned experiments" className="space-y-4">
    {experiments.map((experiment, index) => {
      const number = `${prefix}.${sourceCount + index + 1}`;
      const headingId = skillExperimentHeadingId(index);
      const titleId = `${headingId}-title`;
      const title = <><span className="mr-2 tabular-nums text-muted-foreground">{number}</span> {experiment.title}</>;
      const content = <>
        <p className="text-sm text-muted-foreground">Claims {experiment.claim_ids.join(", ")}</p>
        {showCommands ? <ExperimentResources experiment={experiment} /> : null}
        {stage !== "breakdown" ? <ol role="list" className="space-y-4 border-l pl-3 text-sm sm:pl-5">
          {experiment.steps.map((step, stepIndex) => {
            const stepNumber = `${number}.${stepIndex + 1}`;
            const stepTitle = <><span className="mr-2 tabular-nums text-muted-foreground">{stepNumber}</span> {step.title}</>;
            const stepContent = <>
              <p className="whitespace-pre-wrap">{step.instructions}</p>
              {showCommands ? step.commands
                ? <SharedCommands label={`Commands for step ${stepNumber}`} commands={step.commands} />
                : <p className="text-xs text-muted-foreground">No commands were recorded for this step.</p> : null}
            </>;
            return <li key={stepNumber}>
              <details open className="space-y-2">
                <summary className="cursor-pointer font-medium">{stepTitle}</summary>
                {stepContent}
              </details>
            </li>;
          })}
        </ol> : null}
        {showCommands && experiment.cleanup ? <SharedCommands label="Cleanup commands" commands={experiment.cleanup} /> : null}
      </>;
      return <li key={experiment.id ? `id:${experiment.id}` : number} id={experiment.id ? `experiment-${experiment.id}` : undefined}
        className="scroll-mt-24">
        <section aria-labelledby={titleId} className="min-w-0 space-y-3 border-t py-3">
          <details open className="space-y-3">
            <summary id={titleId} className="scroll-mt-24 cursor-pointer text-base font-semibold">{title}</summary>
            <div id={headingId} tabIndex={-1} className="scroll-mt-24 space-y-3">{content}</div>
          </details>
        </section>
      </li>;
    })}
  </ol>;
}
