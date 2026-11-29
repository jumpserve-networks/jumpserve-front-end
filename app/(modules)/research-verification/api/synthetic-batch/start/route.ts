import { getGoogleUser } from "@/lib/auth";
import { readBoundedBody } from "@/lib/jumpserve-mcp-oauth";
import { getConfiguredSiteUrl, PRODUCTION_SITE_ORIGIN } from "@/lib/site-url";
import { getSyntheticBatchConfiguration, requestSyntheticBatchStart } from "@/lib/synthetic-batch-server";
import { DEFAULT_TRAINING_SET, isTrainingSetId, type TrainingSetId } from "@/lib/training-batch";

export const runtime = "nodejs";

const json = (value: unknown, status: number) => Response.json(value, {
  status, headers: { "Cache-Control": "private, no-store" },
});

export async function POST(request: Request) {
  const configuration = getSyntheticBatchConfiguration();
  if (!configuration) return json({ error: "The synthetic batch control is unavailable." }, 404);
  if (request.headers.get("origin") !== (getConfiguredSiteUrl() ?? PRODUCTION_SITE_ORIGIN)) {
    return json({ error: "Open JumpServe directly to start the synthetic batch." }, 403);
  }
  if (new URL(request.url).search) return json({ error: "Select a training set in the request body." }, 400);

  const user = await getGoogleUser().catch(() => undefined);
  if (user === undefined) return json({ error: "JumpServe could not verify your sign-in." }, 503);
  if (!user) return json({ error: "Sign in with Google to start the synthetic batch." }, 401);
  if (user.id !== configuration.ownerId) return json({ error: "Only the batch owner can start it." }, 403);

  let trainingSet: TrainingSetId = DEFAULT_TRAINING_SET;
  try {
    // Older clients send an empty body, sometimes as a zero-byte stream.
    const body = request.body ? await readBoundedBody(request, 256) : "";
    if (body) {
      const selection: unknown = JSON.parse(body);
      if (!selection || typeof selection !== "object" || Object.keys(selection).length !== 1 ||
          !("trainingSet" in selection) || !isTrainingSetId(selection.trainingSet)) {
        throw new Error("Invalid training set selection");
      }
      trainingSet = selection.trainingSet;
    }
  } catch {
    return json({ error: "Choose a valid training set." }, 400);
  }

  try {
    const batchId = await requestSyntheticBatchStart({ ...configuration, trainingSet });
    return json({ batchId }, 202);
  } catch {
    return json({ error: "JumpServe could not create the batch request." }, 502);
  }
}
