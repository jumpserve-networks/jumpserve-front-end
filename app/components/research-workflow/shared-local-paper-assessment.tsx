"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { EXPERIMENT_SETUP_TITLE, type PaperAssessmentStep } from "@/lib/paper-assessment-wizard";
import { paperDetailTree } from "@/lib/paper-detail-dependencies";
import { PAPER_BREAKDOWN_SECTIONS } from "@/lib/research-paper-breakdown";
import { researchAssessmentStepPath } from "@/lib/research-pathways";
import type { SharedLocalPaperAssessment, SharedTerminalBlock } from "@/lib/shared-local-paper-assessment";
import { PaperClaimCriterion } from "./paper-evidence";
import { PaperDetailOutline } from "./paper-detail-outline";
import { CommandBlock, TerminalInputs } from "./paper-terminal-commands";
import { SHARED_TERMINAL_LAYOUT } from "@/lib/paper-terminal-commands";

const steps = [{ id: "breakdown", label: "Step 2 · Paper Breakdown" }, { id: "implementation", label: "Step 3 · Experiment Steps" }, { id: "execution", label: `Step 4 · ${EXPERIMENT_SETUP_TITLE}` }] as const;
function SharedCommand({ block, label, study, index, initiallyOpen = false }: { block: SharedTerminalBlock; label: string; study: string; index: number; initiallyOpen?: boolean }) {
  return block.redacted_preview !== undefined ? <details open={initiallyOpen} className="space-y-2 text-sm">
    <summary className="cursor-pointer text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2">Shared command text · {label}</summary>
    <p className="text-xs text-muted-foreground">{block.notes} This preview is for review; copyable original commands remain with the owner.</p>
    <pre tabIndex={0} aria-label={`Commands for ${label}`} className="max-h-96 overflow-auto bg-muted/40 p-3 font-mono text-xs whitespace-pre [overflow-wrap:normal]"><code>{block.redacted_preview}</code></pre>
  </details> : <CommandBlock block={block} label={label} study={study} index={index} layout={SHARED_TERMINAL_LAYOUT} initiallyOpen={initiallyOpen} />;
}
export function SharedLocalPaperAssessment({ value, requested, header }: { value: SharedLocalPaperAssessment; requested: PaperAssessmentStep; header?: ReactNode }) {
  const current = steps.find(s => s.id === requested)?.id ?? "breakdown";
  return <section aria-label="Shared local assessment" className="space-y-6">
    <nav aria-label="Shared assessment steps" className="flex flex-wrap gap-3 border-b pb-4">
      {steps.map(step => <Link key={step.id} href={researchAssessmentStepPath(value.study_id, step.id)} scroll={false} aria-current={current === step.id ? "step" : undefined} className="rounded-md border px-3 py-2 text-sm aria-[current=step]:bg-secondary focus-visible:outline-2 focus-visible:outline-offset-2">{step.label}</Link>)}
    </nav>
    {header}
    <div className="max-w-5xl space-y-2 border-y py-4 text-sm">
      <p className="font-medium">Prepared with local Codex · Read-only assessment</p>
      <p>Paper breakdown, experiment plans and commands are available for review. No networking experiments were run, and these outputs have not passed the API workflow’s independent review or Linux sandbox checks.</p>
      <p className="text-muted-foreground">{value.projection.note}{value.projection.redacted ? ` ${value.projection.redacted} additional text redactions.` : ""}</p>
    </div>
    {current === "breakdown" ? <div className="max-w-5xl space-y-6">
      <h2 className="text-lg font-semibold">Paper Breakdown</h2>
      {value.provenance ? <p className="text-sm">{value.provenance.statement}</p> : null}
      {PAPER_BREAKDOWN_SECTIONS.map((section, index) => <section key={section.id} aria-labelledby={`shared-${section.id}`}><details open className="space-y-3">
        <summary className="cursor-pointer"><h3 id={`shared-${section.id}`} className="inline font-semibold">{index + 1}. {section.title}</h3></summary>
        <PaperDetailOutline nodes={paperDetailTree(value.sections[section.id], String(index + 1))}
          summaryLabel={item => item.label ?? "Details"} renderDetail={item => <>
          {item.kind === "reported_result" ? <p className="text-xs text-muted-foreground">Paper-reported assertion{value.provenance?.classification === "synthetic" ? " · Fabricated value" : ""}</p> : null}
          <p>{item.description}</p>
          {item.specification ? <dl className="space-y-2">{Object.entries(item.specification).map(([key, text]) => <div key={key}><dt className="font-medium capitalize">{key}</dt><dd>{text}</dd></div>)}</dl> : null}
          {item.criterion ? <PaperClaimCriterion criterion={item.criterion} /> : null}
          <p className="text-xs text-muted-foreground">Source PDF {item.pages.length === 1 ? "page" : "pages"} {item.pages.join(", ")}. Source quotations are omitted from this shared copy.</p>
        </>} />
      </details></section>)}
      {value.implementation_choices.length ? <details open className="space-y-3">
        <summary className="cursor-pointer"><h3 className="inline font-semibold">Implementation choices</h3></summary>
        <ul className="space-y-3 text-sm">{value.implementation_choices.map(choice => <li key={choice.name}>
          <details open><summary className="cursor-pointer font-medium">{choice.name}</summary><p>{choice.reason}</p></details>
        </li>)}</ul>
      </details> : null}
      <p className="text-sm text-muted-foreground">{value.limitation}</p>
    </div> : <div className="max-w-5xl space-y-8">
      <h2 className="text-lg font-semibold">{current === "execution" ? EXPERIMENT_SETUP_TITLE : "Experiment Steps"}</h2>
      {value.plan.experiments.map((experiment, i) => {
        const index = i + 1, scripts = value.scripts[i];
        const stages = experiment.stages ?? [{ title: "Steps", steps: experiment.steps }];
        return <details open key={i} className="space-y-5 [overflow-wrap:anywhere]">
          <summary className="cursor-pointer"><h3 className="inline font-semibold">{index}. {experiment.title}</h3></summary>
          {current === "execution" ? <>
            {scripts.inputs.length ? <TerminalInputs inputs={scripts.inputs} /> : null}
            <details open className="space-y-2">
              <summary className="cursor-pointer"><h4 className="inline font-medium">Shared setup script</h4></summary>
              <SharedCommand block={scripts.setup} label="shared setup" study={value.study_id} index={index} initiallyOpen />
            </details>
          </> : null}
          {stages.map((stage, s) => <details open key={s} className="space-y-4 pl-3 sm:pl-5">
            <summary className="cursor-pointer"><h4 className="inline font-medium">{index}.{s + 1} {stage.title}</h4></summary>
            <ol className="space-y-5 pl-3 text-sm">{stage.steps.map((action, a) => {
              const ref = experiment.stages ? `${index}.${s + 1}.${a + 1}` : `${index}.${a + 1}`;
              return <li key={ref}><details open className="space-y-2">
                <summary className="cursor-pointer"><h5 className="inline font-medium">{ref} {action.title}{action.basis === "proposed" ? " · Proposed implementation" : ""}</h5></summary>
                <p>{action.instructions}</p>
                {current === "execution" ? <SharedCommand block={scripts.actions[ref]} label={`step ${ref}`} study={value.study_id} index={index} /> : null}
              </details></li>;
            })}</ol>
          </details>)}
          {experiment.open_questions.length ? <details open className="space-y-2 text-sm"><summary className="cursor-pointer font-medium">Decisions to resolve before execution</summary><ul className="list-disc space-y-2 pl-5">{experiment.open_questions.map((text, n) => <li key={n}>{text}</li>)}</ul></details> : null}
          {current === "execution" ? <SharedCommand block={scripts.cleanup} label="experiment cleanup" study={value.study_id} index={index} /> : null}
        </details>;
      })}
    </div>}
  </section>;
}
