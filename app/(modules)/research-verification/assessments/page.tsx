import { permanentRedirect } from "next/navigation";
import { Assessments } from "@/app/components/research-workflow/assessments";
import { assessmentListFilters } from "@/lib/research-assessment-list";
import { researchSearchSuffix } from "@/lib/research-pathways";
import { IN_PROGRESS_ASSESSMENTS_PATH, MY_ASSESSMENTS_PATH } from "@/lib/test-modules";

export const dynamic = "force-dynamic";

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { mine, status, ...query } = await searchParams;
  if (status === "in-progress") permanentRedirect(IN_PROGRESS_ASSESSMENTS_PATH + researchSearchSuffix(query));
  if (mine === "1") permanentRedirect(MY_ASSESSMENTS_PATH + researchSearchSuffix({ status, ...query }));
  const { before, name, view } = assessmentListFilters(query);
  return <Assessments
    key={`all:${before ?? "newest"}:${name}`}
    before={before}
    mine={false}
    inProgress={false}
    name={name}
    view={view}
  />;
}
