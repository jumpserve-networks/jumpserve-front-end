"use client";

import { useId } from "react";
import { Input } from "@/app/components/ui/input";
import { Textarea } from "@/app/components/ui/textarea";
import { ASSESSMENT_MATERIALS_API, ASSESSMENT_MATERIALS_BUCKET, MAX_CLARIFICATION_LENGTH, MAX_MATERIAL_BYTES, parseMaterialFile, parseMaterialRepository } from "@/lib/assessment-materials";
import { isUploadedAssessmentStatus, type AssessmentVisibility } from "@/lib/local-assessment-source";
import { createClient } from "@/lib/supabase/client";

export function materialsFormValues(form: FormData) {
  const text = (name: string) => String(form.get(name) ?? "").trim();
  const file = form.get("materials-file");
  return {
    file: file instanceof File && file.name ? file : undefined,
    url: text("materials-repository"), revision: text("materials-revision"),
    clarification: text("materials-clarification"), repositoryToken: text("materials-token"),
  };
}

export function hasSupportingMaterials(values: ReturnType<typeof materialsFormValues>) {
  return Boolean(values.file || values.url || values.revision || values.clarification || values.repositoryToken);
}

export async function startWithSupportingMaterials({ values, sourceId, assessmentId, claimIds, token, visibility, maxExperimentMinutes }: {
  values: ReturnType<typeof materialsFormValues>;
  sourceId: string;
  assessmentId: string;
  claimIds?: string[];
  token: string;
  visibility: AssessmentVisibility;
  maxExperimentMinutes: number;
}) {
  const { file, url, revision, clarification, repositoryToken } = values;
  const repository = url ? parseMaterialRepository({ url, revision }) : null;
  if ((url || revision) && !repository) throw new Error("Use an HTTPS code link and the full commit SHA for a GitHub repository.");
  const request = async (data: object) => {
    const response = await fetch(ASSESSMENT_MATERIALS_API, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ source_id: sourceId, assessment_id: assessmentId, ...data }),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new Error(result?.error ?? "JumpServe could not prepare these inputs. Try again.");
    return result;
  };
  let metadata;
  if (file) {
    if (file.size < 1 || file.size > MAX_MATERIAL_BYTES) throw new Error("Choose a supporting file up to 32 MB.");
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer())),
      byte => byte.toString(16).padStart(2, "0")).join("");
    metadata = parseMaterialFile({ name: file.name, sha256, byte_count: file.size });
    if (!metadata) throw new Error("Rename the file using letters, numbers, spaces, dots, underscores, or hyphens.");
    const ticket = await request({ action: "upload", file: metadata });
    if (ticket.status === "pending") {
      // The start request verifies the exact object even when the upload response was lost.
      await createClient().storage.from(ASSESSMENT_MATERIALS_BUCKET).uploadToSignedUrl(ticket.path, ticket.token,
        file.slice(0, file.size, "application/octet-stream"), { contentType: "application/octet-stream", upsert: false }).catch(() => null);
    }
  }
  const { status } = await request({ action: "start", visibility, max_experiment_minutes: maxExperimentMinutes,
    claim_ids: claimIds, file: metadata, repository: repository ?? undefined,
    clarification: clarification || undefined, repository_token: repositoryToken || undefined });
  if (!isUploadedAssessmentStatus(status)) throw new Error("JumpServe could not confirm the assessment start. Try again.");
  return status;
}

export function AssessmentMaterialsFields({ disabled, onChange }: { disabled: boolean; onChange?: () => void }) {
  const id = useId();
  return <fieldset className="space-y-3" disabled={disabled} onChange={onChange}>
    <div className="space-y-1">
      <label className="text-sm font-medium" htmlFor={`${id}-repo`}>Code link</label>
      <Input id={`${id}-repo`} name="materials-repository" type="url" maxLength={1000} placeholder="https://github.com/owner/repository"
        aria-describedby={`${id}-repo-hint`} />
      <p id={`${id}-repo-hint`} className="text-xs text-muted-foreground">JumpServe fetches GitHub snapshots. For another code host, attach a copy.</p>
    </div>
    <div className="space-y-1">
      <label className="text-sm font-medium" htmlFor={`${id}-revision`}>Commit or revision</label>
      <Input id={`${id}-revision`} name="materials-revision" maxLength={120} placeholder="Full commit SHA for GitHub" />
    </div>
    <details className="space-y-2">
      <summary className="cursor-pointer text-sm font-medium">Grant access to a private GitHub repository</summary>
      <div className="space-y-1">
        <label className="text-sm font-medium" htmlFor={`${id}-token`}>GitHub access token</label>
        <Input id={`${id}-token`} name="materials-token" type="password" autoComplete="off" maxLength={260} aria-describedby={`${id}-token-hint`} />
        <p id={`${id}-token-hint`} className="text-xs text-muted-foreground">Use a short-lived token with Contents read access to this repository. JumpServe uses it once to fetch the pinned snapshot.</p>
      </div>
    </details>
    <div className="space-y-1">
      <label className="text-sm font-medium" htmlFor={`${id}-file`}>Dataset or supporting file</label>
      <Input id={`${id}-file`} name="materials-file" type="file" aria-describedby={`${id}-file-hint`} />
      <p id={`${id}-file-hint`} className="text-xs text-muted-foreground">One file up to 32 MB. Bundle related files in an archive.</p>
    </div>
    <div className="space-y-1">
      <label className="text-sm font-medium" htmlFor={`${id}-clarification`}>Setup clarification</label>
      <Textarea id={`${id}-clarification`} name="materials-clarification" rows={3} maxLength={MAX_CLARIFICATION_LENGTH}
        placeholder="Describe the missing conditions or how to interpret the supplied files." />
    </div>
  </fieldset>;
}
