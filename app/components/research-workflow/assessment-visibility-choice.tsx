import { Input } from "@/app/components/ui/input";
import type { AssessmentVisibility } from "@/lib/local-assessment-source";

export function AssessmentVisibilityChoice({ visibility, onChange, disabled }: {
  visibility: AssessmentVisibility;
  onChange: (visibility: AssessmentVisibility) => void;
  disabled: boolean;
}) {
  return <fieldset disabled={disabled} className="space-y-2">
    <legend className="text-sm font-medium">Assessment visibility</legend>
    <div className="space-y-2 text-sm">
      <label className="flex items-start gap-2">
        <Input className="mt-0.5 size-4 shrink-0 border-0 p-0 accent-primary shadow-none dark:bg-transparent" type="radio" name="assessment-visibility" value="public"
          checked={visibility === "public"} onChange={() => onChange("public")} />
        <span><span className="font-medium">Public</span><span className="block text-muted-foreground">Anyone can view the completed assessment. Your uploaded files stay private.</span></span>
      </label>
      <label className="flex items-start gap-2">
        <Input className="mt-0.5 size-4 shrink-0 border-0 p-0 accent-primary shadow-none dark:bg-transparent" type="radio" name="assessment-visibility" value="private"
          checked={visibility === "private"} onChange={() => onChange("private")} />
        <span><span className="font-medium">Private</span><span className="block text-muted-foreground">Only you can view the assessment.</span></span>
      </label>
    </div>
  </fieldset>;
}
