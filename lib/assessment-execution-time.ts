import type { AssessmentBundle } from "@/lib/jumpserve-assessment-bundle";

type Run = AssessmentBundle["runs"][number];

export function recordedExecutionTime(runs: Run[]) {
  if (!runs.length) return undefined;
  const intervals = [];
  for (const run of runs) {
    if (run.finished_at === undefined) return undefined;
    const start = Date.parse(run.started_at);
    const end = Date.parse(run.finished_at);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
    intervals.push({ start, end });
  }
  intervals.sort((a, b) => a.start - b.start);
  let duration = 0;
  let previousEnd = -Infinity;
  for (const { start, end } of intervals) {
    duration += Math.max(0, end - Math.max(start, previousEnd));
    previousEnd = Math.max(previousEnd, end);
  }
  return duration;
}

export function assessmentExecutionTimes(runs: Run[]) {
  function measure(grouped: Map<string, Run[]>) {
    return new Map(Array.from(grouped, ([id, entries]) => [id, recordedExecutionTime(entries)]));
  }
  function add(groups: Map<string, Run[]>, id: string, run: Run) {
    const group = groups.get(id);
    if (group) group.push(run);
    else groups.set(id, [run]);
  }

  const byClaim = new Map<string, Run[]>();
  const byExperiment = new Map<string, Run[]>();
  for (const run of runs) {
    if (run.experiment_id) add(byExperiment, run.experiment_id, run);
    for (const id of new Set(run.measurements.map(measurement => measurement.claim_id))) {
      add(byClaim, id, run);
    }
  }
  return { claims: measure(byClaim), experiments: measure(byExperiment) };
}
