import { permanentRedirect } from "next/navigation";
import { Assessments } from "@/app/components/research-workflow/assessments";
import { assessmentListFilters } from "@/lib/research-assessment-list";
import { researchSearchSuffix } from "@/lib/research-pathways";
import { MY_ASSESSMENTS_PATH } from "@/lib/test-modules";

export const dynamic = "force-dynamic";
export const metadata = { title: "My Assessments" };

export default async function MyAssessmentsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { mine, ...query } = await searchParams;
  if (mine !== undefined) permanentRedirect(MY_ASSESSMENTS_PATH + researchSearchSuffix(query));
  const filters = assessmentListFilters(query);
  return <Assessments key={`mine:${filters.before ?? "newest"}:${filters.name}`} {...filters} mine inProgress={false} />;
}
