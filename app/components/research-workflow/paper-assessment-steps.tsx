"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import type { ReactNode } from "react";
import { Button } from "@/app/components/ui/button";
import { PAPER_ASSESSMENT_STEPS, paperAssessmentStepPath, parsePaperAssessmentStep, parsePaperAssessmentStepNumber, type PaperAssessmentStep } from "@/lib/paper-assessment-wizard";
import { researchAssessmentPath, researchAssessmentStepPath } from "@/lib/research-pathways";
import { NEW_ASSESSMENT_PATH } from "@/lib/test-modules";

export type PaperWizardNavigation = { requestedStep?: PaperAssessmentStep; navigate: (step: PaperAssessmentStep) => void };
export function PaperWizardRoute({ assessmentId, children }: { assessmentId: string; children: (navigation: PaperWizardNavigation) => ReactNode }) {
  const pathname = usePathname(), params = useSearchParams(), router = useRouter();
  function navigate(step: PaperAssessmentStep) {
    const query = new URLSearchParams(params.toString());
    query.delete("step");
    const search = query.toString();
    router.push(researchAssessmentStepPath(assessmentId, step) + (search ? `?${search}` : ""), { scroll: false });
  }
  const prefix = `${researchAssessmentPath(assessmentId)}/step/`;
  const numberedStep = pathname.startsWith(prefix) ? parsePaperAssessmentStepNumber(pathname.slice(prefix.length)) : undefined;
  return children({ requestedStep: numberedStep ?? parsePaperAssessmentStep(params.get("step")), navigate });
}

export function PaperAssessmentSteps({ current = "upload", assessment = false, implementation = false, execution = false, results = false,
  busy = false, onStep, path, suffix = "", executionTitle }: {
  current?: PaperAssessmentStep; assessment?: boolean; implementation?: boolean; execution?: boolean; results?: boolean; busy?: boolean; onStep?: (step: PaperAssessmentStep) => void; path?: string; suffix?: string; executionTitle?: string;
}) {
  const available = { upload: true, breakdown: assessment, implementation, execution, results };
  return <nav aria-label="Assessment steps" className="border-b pb-4">
    <ol className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
      {PAPER_ASSESSMENT_STEPS.map((step, index) => {
        const href = !available[step.id] ? undefined : path ? paperAssessmentStepPath(path, step.id) + suffix : step.id === "upload" && !onStep ? NEW_ASSESSMENT_PATH : undefined;
        return <li key={step.id}>
          <Button nativeButton={!href} render={href ? <Link href={href} scroll={step.id === "upload" ? undefined : false} /> : undefined} variant={current === step.id ? "secondary" : "ghost"} className="h-auto w-full justify-start gap-3 whitespace-normal px-3 py-3 text-left" aria-current={current === step.id ? "step" : undefined}
            disabled={busy || !available[step.id]} onClick={href ? undefined : () => onStep?.(step.id)}>
            <span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold">{index + 1}</span>
            <span><span className="sr-only">Step {index + 1}: </span>{step.id === "execution" ? executionTitle ?? step.title : step.title}</span>
          </Button>
        </li>;
      })}
    </ol>
  </nav>;
}
