import { Assessments } from "@/app/components/research-workflow/assessments";

export const dynamic = "force-dynamic";

export default async function Page({ searchParams }: { searchParams: Promise<{ before?: string | string[]; mine?: string | string[]; name?: string | string[]; status?: string | string[]; view?: string | string[] }> }) {
  const { before, mine, name, status, view } = await searchParams;
  const inProgress = status === "in-progress";
  const cursor = inProgress ? undefined : Array.isArray(before) ? "invalid" : before;
  const filter = typeof name === "string" ? name.trim() : "";
  const mineOnly = !inProgress && mine === "1";
  return <Assessments
    key={`${inProgress ? "in-progress" : mineOnly ? "mine" : "all"}:${cursor ?? "newest"}:${filter}`}
    before={cursor}
    mine={mineOnly}
    inProgress={inProgress}
    name={filter}
    view={view === "card" ? "card" : "table"}
  />;
}
