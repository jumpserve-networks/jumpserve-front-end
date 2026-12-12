"use client";

import { useId } from "react";
import { Input } from "@/app/components/ui/input";
import { DEFAULT_EXPERIMENT_MINUTES, MAX_EXPERIMENT_MINUTES } from "@/lib/local-assessment-source";

export function experimentMinutesFromForm(form: FormData) {
  return Number(form.get("max_experiment_minutes") ?? DEFAULT_EXPERIMENT_MINUTES);
}

export function AssessmentExperimentTime({ disabled, defaultMinutes = DEFAULT_EXPERIMENT_MINUTES }: {
  disabled?: boolean;
  defaultMinutes?: number;
}) {
  const id = useId();
  return <details className="space-y-2 py-1">
    <summary className="cursor-pointer text-sm font-medium">Advanced options</summary>
    <div className="space-y-1">
      <label htmlFor={id} className="text-sm font-medium">Maximum experiment time</label>
      <div className="flex items-center gap-2">
        <Input id={id} name="max_experiment_minutes" type="number" min={1} max={MAX_EXPERIMENT_MINUTES} step={1}
          defaultValue={defaultMinutes} required disabled={disabled} aria-describedby={`${id}-hint`} className="w-28" />
        <span className="text-sm text-muted-foreground">minutes</span>
      </div>
      <p id={`${id}-hint`} className="text-xs text-muted-foreground">Up to 48 hours. The assessment can finish sooner.</p>
    </div>
  </details>;
}
