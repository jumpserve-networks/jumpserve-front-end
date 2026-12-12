"use client";

import { useId, useState, type ReactNode } from "react";
import { Input } from "@/app/components/ui/input";
import { DEFAULT_EXPERIMENT_MINUTES, formatExperimentMinutes, MAX_EXPERIMENT_MINUTES } from "@/lib/local-assessment-source";

const SLIDER_STEP_MINUTES = 30;

export function experimentMinutesFromForm(form: FormData) {
  return Number(form.get("max_experiment_minutes") ?? DEFAULT_EXPERIMENT_MINUTES);
}

export function AssessmentAdvancedOptions({ children, disabled, defaultMinutes = DEFAULT_EXPERIMENT_MINUTES, slider = false }: {
  children?: ReactNode;
  disabled?: boolean;
  defaultMinutes?: number;
  slider?: boolean;
}) {
  const id = useId();
  const [selectedMinutes, setSelectedMinutes] = useState(defaultMinutes);
  const duration = formatExperimentMinutes(selectedMinutes);
  return <details className="space-y-3 py-1">
    <summary className="cursor-pointer text-sm font-medium">Advanced options</summary>
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-x-3">
        <label htmlFor={id} className="text-sm font-medium">Maximum experiment time</label>
        {slider ? <output htmlFor={id} aria-live="off" className="text-sm font-medium tabular-nums">{duration}</output> : null}
      </div>
      {slider ? <>
        <Input id={id} name="max_experiment_minutes" type="range" min={SLIDER_STEP_MINUTES} max={MAX_EXPERIMENT_MINUTES} step={SLIDER_STEP_MINUTES}
          value={selectedMinutes} onChange={event => setSelectedMinutes(event.currentTarget.valueAsNumber)} disabled={disabled}
          aria-valuetext={duration}
          className="h-7 cursor-pointer border-0 px-0 py-0 accent-primary shadow-none dark:bg-transparent" />
        <div className="flex justify-between text-xs text-muted-foreground" aria-hidden="true">
          <span>{SLIDER_STEP_MINUTES} min</span><span>48 hours</span>
        </div>
      </> : <div className="flex items-center gap-2">
        <Input id={id} name="max_experiment_minutes" type="number" min={1} max={MAX_EXPERIMENT_MINUTES} step={1}
          defaultValue={defaultMinutes} required disabled={disabled} aria-describedby={`${id}-hint`} className="w-28" />
        <span className="text-sm text-muted-foreground">minutes</span>
      </div>}
      {slider ? null : <p id={`${id}-hint`} className="text-xs text-muted-foreground">Up to 48 hours.</p>}
    </div>
    {children}
  </details>;
}
