import { permanentRedirect } from "next/navigation";
import { Assessments } from "@/app/components/research-workflow/assessments";
import { assessmentListFilters } from "@/lib/research-assessment-list";
import { researchSearchSuffix } from "@/lib/research-pathways";
import { ASSESSMENTS_PATH, MY_ASSESSMENTS_PATH } from "@/lib/test-modules";

export const dynamic = "force-dynamic";

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { mine, ...query } = await searchParams;
  const inProgress = query.status === "in-progress";
  if (mine === "1") permanentRedirect((inProgress ? ASSESSMENTS_PATH : MY_ASSESSMENTS_PATH) + researchSearchSuffix(query));
  const { before, name, view } = assessmentListFilters(query);
  const cursor = inProgress ? undefined : before;
  return <Assessments
    key={`${inProgress ? "in-progress" : "all"}:${cursor ?? "newest"}:${name}`}
    before={cursor}
    mine={false}
    inProgress={inProgress}
    name={name}
    view={view}
  />;
}
