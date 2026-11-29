import { StartSyntheticBatch } from "@/app/components/research-workflow/start-synthetic-batch";
import { TrainingBatchHistory } from "@/app/components/research-workflow/training-batch-history";
import { requireGoogleUser } from "@/lib/auth";
import { getSyntheticBatchConfiguration, getTrainingBatchHistorySource, loadTrainingBatchHistory } from "@/lib/synthetic-batch-server";
import { TRAINING_BATCHES_PATH } from "@/lib/test-modules";
import { parseTrainingBatchPage } from "@/lib/training-batch";

export const dynamic = "force-dynamic";

const historyPath = (page: number) => page > 1 ? `${TRAINING_BATCHES_PATH}?page=${page}` : TRAINING_BATCHES_PATH;

export default async function Page({ searchParams }: { searchParams: Promise<{ page?: string | string[] }> }) {
  const { page } = await searchParams;
  const current = typeof page === "string" ? parseTrainingBatchPage(page) ?? 1 : 1;
  const user = await requireGoogleUser(historyPath(current));
  const source = getTrainingBatchHistorySource();
  const configuration = getSyntheticBatchConfiguration();
  const history = source ? await loadTrainingBatchHistory(source, current) : null;

  return <main className="mx-auto max-w-6xl space-y-6 px-4 py-6">
    <StartSyntheticBatch title="Training Batches" disabled={user.id !== configuration?.ownerId} />
    {source
      ? <TrainingBatchHistory key={current} initialPage={current} initialHistory={history} archived={source.kind === "local"} />
      : <p className="text-sm">Training batch history is unconfigured for this environment.</p>}
  </main>;
}
