"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent } from "react";
import { Button } from "@/app/components/ui/button";
import { Checkbox } from "@/app/components/ui/checkbox";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/app/components/ui/sheet";
import { MAX_MATERIAL_CLAIMS } from "@/lib/assessment-materials";
import { requireAccessToken } from "@/lib/browser-auth";
import { EXPERIMENT_TIME_ERROR, isExperimentMinutes, localAssessmentSourcePage, type AssessmentVisibility } from "@/lib/local-assessment-source";
import { AssessmentAdvancedOptions, experimentMinutesFromForm } from "./assessment-advanced-options";
import { AssessmentMaterialsFields, materialsFormValues, startWithSupportingMaterials } from "./assessment-materials-fields";
import { AssessmentVisibilityChoice } from "./assessment-visibility-choice";
import { useUploadedAssessments } from "./paper-uploads-provider";

export function AssessmentMaterialsDrawer({ ownerId, assessmentId, title, claims }: {
  ownerId: string;
  assessmentId: string;
  title: string;
  claims: Array<{ id: string; claim: string }>;
}) {
  const router = useRouter();
  const { track } = useUploadedAssessments();
  const attempt = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [visibility, setVisibility] = useState<AssessmentVisibility>("public");
  const [error, setError] = useState("");

  async function resume(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const maxExperimentMinutes = experimentMinutesFromForm(form);
    if (!isExperimentMinutes(maxExperimentMinutes)) {
      setError(EXPERIMENT_TIME_ERROR);
      return;
    }
    const claimIds = form.getAll("claim").map(String);
    if (!claimIds.length) {
      setError("Choose at least one claim to resume.");
      return;
    }
    if (claimIds.length > MAX_MATERIAL_CLAIMS) {
      setError(`Choose up to ${MAX_MATERIAL_CLAIMS} claims per follow-up.`);
      return;
    }
    setBusy(true);
    setError("");
    const assessment = attempt.current ??= crypto.randomUUID();
    try {
      const token = await requireAccessToken("Sign in to resume an experiment.", ownerId);
      const status = await startWithSupportingMaterials({ values: materialsFormValues(form), sourceId: assessmentId,
        assessmentId: assessment, claimIds, token, visibility, maxExperimentMinutes });
      track({ assessmentId: assessment, ownerId, status, followUp: true });
      router.push(localAssessmentSourcePage(assessment));
    } catch (error) {
      setError(error instanceof Error ? error.message : "JumpServe could not start the follow-up. Try again.");
      setBusy(false);
    }
  }

  return <Sheet>
    <SheetTrigger render={<Button type="button" variant="outline" size="sm" />} aria-label={`Provide missing inputs for ${title}`}>
      Provide missing inputs
    </SheetTrigger>
    <SheetContent className="overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
      <SheetHeader className="pr-14">
        <SheetTitle>Provide missing inputs</SheetTitle>
        <SheetDescription>{title}. JumpServe saves a follow-up assessment linked to the original.</SheetDescription>
      </SheetHeader>
      <form className="space-y-5 px-4 pb-6" onSubmit={resume} onChange={() => { attempt.current = null; }}>
        <fieldset className="space-y-2" disabled={busy}>
          <legend className="mb-2 text-sm font-medium">Claims to resume</legend>
          {claims.length > MAX_MATERIAL_CLAIMS ? <p className="text-sm text-muted-foreground">
            Select up to {MAX_MATERIAL_CLAIMS} claims per follow-up.
          </p> : null}
          {claims.map(claim => <label key={claim.id} className="flex items-start gap-2 text-sm">
            <Checkbox name="claim" value={claim.id} defaultChecked={claims.length <= MAX_MATERIAL_CLAIMS} disabled={busy} className="mt-0.5" />
            <span>{claim.claim}</span>
          </label>)}
        </fieldset>
        <AssessmentMaterialsFields disabled={busy} />
        <AssessmentVisibilityChoice visibility={visibility} onChange={setVisibility} disabled={busy} />
        <AssessmentAdvancedOptions disabled={busy} />
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <Button type="submit" disabled={busy}>{busy ? "Preparing follow-up…" : "Resume affected experiments"}</Button>
      </form>
    </SheetContent>
  </Sheet>;
}
