"use client";

import { useRouter } from "next/navigation";
import type { FormEvent } from "react";
import { Button } from "@/app/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/app/components/ui/sheet";
import { localAssessmentSourcePage } from "@/lib/local-assessment-source";
import { AssessmentAdvancedOptions } from "./assessment-advanced-options";
import { AssessmentFollowUpClaims, useAssessmentFollowUp } from "./assessment-follow-up";
import { AssessmentMaterialsFields } from "./assessment-materials-fields";
import { AssessmentVisibilityChoice } from "./assessment-visibility-choice";

export function AssessmentMaterialsDrawer({ ownerId, assessmentId, title, claims }: {
  ownerId: string;
  assessmentId: string;
  title: string;
  claims: Array<{ id: string; claim: string }>;
}) {
  const router = useRouter();
  const { busy, error, visibility, setVisibility, edit, submit } = useAssessmentFollowUp(assessmentId, ownerId);

  async function resume(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const result = await submit(new FormData(event.currentTarget));
    if (result) router.push(localAssessmentSourcePage(result.assessmentId));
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
      <form className="space-y-5 px-4 pb-6" onSubmit={resume} onChange={edit}>
        <AssessmentFollowUpClaims claims={claims} disabled={busy} />
        <AssessmentMaterialsFields disabled={busy} />
        <AssessmentVisibilityChoice visibility={visibility} onChange={setVisibility} disabled={busy} />
        <AssessmentAdvancedOptions disabled={busy} />
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <Button type="submit" disabled={busy}>{busy ? "Preparing follow-up…" : "Resume affected experiments"}</Button>
      </form>
    </SheetContent>
  </Sheet>;
}
