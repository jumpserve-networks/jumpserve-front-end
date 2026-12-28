"use client";

import { useRef, useState } from "react";
import { Checkbox } from "@/app/components/ui/checkbox";
import { MAX_MATERIAL_CLAIMS } from "@/lib/assessment-materials";
import { requireAccessToken } from "@/lib/browser-auth";
import { EXPERIMENT_TIME_ERROR, isExperimentMinutes, type AssessmentVisibility } from "@/lib/local-assessment-source";
import { experimentMinutesFromForm } from "./assessment-advanced-options";
import { materialsFormValues, startWithSupportingMaterials } from "./assessment-materials-fields";
import { useUploadedAssessments } from "./paper-uploads-provider";

type FollowUpClaim = { id: string; claim: string };

export function AssessmentFollowUpClaims({ claims, disabled }: { claims: FollowUpClaim[]; disabled: boolean }) {
  return <fieldset className="space-y-2" disabled={disabled}>
    <legend className="mb-2 text-sm font-medium">Claims to resume</legend>
    {claims.length > MAX_MATERIAL_CLAIMS ? <p className="text-sm text-muted-foreground">
      Select up to {MAX_MATERIAL_CLAIMS} claims per follow-up.
    </p> : null}
    {claims.map(claim => <label key={claim.id} className="flex items-start gap-2 text-sm">
      <Checkbox name="claim" value={claim.id} defaultChecked={claims.length <= MAX_MATERIAL_CLAIMS} disabled={disabled} className="mt-0.5" />
      <span>{claim.claim}</span>
    </label>)}
  </fieldset>;
}

export function useAssessmentFollowUp(assessmentId: string, ownerId: string, defaultVisibility: AssessmentVisibility = "public") {
  const { track } = useUploadedAssessments();
  const attempt = useRef<string | null>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [visibility, setVisibility] = useState(defaultVisibility);
  const [error, setError] = useState("");

  function edit() {
    if (!pending.current) attempt.current = null;
    setError("");
  }

  async function submit(form: FormData) {
    if (pending.current) return;
    const maxExperimentMinutes = experimentMinutesFromForm(form);
    if (!isExperimentMinutes(maxExperimentMinutes)) {
      setError(EXPERIMENT_TIME_ERROR);
      return;
    }
    const claimIds = form.getAll("claim").map(String);
    if (!claimIds.length || claimIds.length > MAX_MATERIAL_CLAIMS) {
      setError(claimIds.length ? `Choose up to ${MAX_MATERIAL_CLAIMS} claims per follow-up.` : "Choose at least one claim to resume.");
      return;
    }
    const values = materialsFormValues(form);
    if (!values.file && !values.url && !values.revision && !values.repositoryToken && !values.clarification) {
      setError(form.has("materials-repository")
        ? "Add a note, attach a file, or share a code link."
        : "Write a reply or attach a file.");
      return;
    }
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const assessment = attempt.current ??= crypto.randomUUID();
      const token = await requireAccessToken("Sign in to resume an experiment.", ownerId);
      const status = await startWithSupportingMaterials({ values, sourceId: assessmentId, assessmentId: assessment,
        claimIds, token, visibility, maxExperimentMinutes });
      track({ assessmentId: assessment, ownerId, status, followUp: true });
      return { assessmentId: assessment, note: values.clarification, fileName: values.file?.name };
    } catch (error) {
      setError(error instanceof Error ? error.message : "JumpServe could not start the follow-up. Try again.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return { busy, visibility, setVisibility, error, edit, submit };
}
