import "server-only";
import { fromIni } from "@aws-sdk/credential-provider-ini";
import { GetObjectCommand, paginateListObjectsV2, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SendCommandCommand, SSMClient } from "@aws-sdk/client-ssm";
import { listLocalTrainingBatches, readLocalTrainingBatch } from "@/lib/local-training-batch-history";
import { isResearchId } from "@/lib/research-experiment-queue";
import { projectTrainingBatchActivity } from "@/lib/training-batch-activity";
import {
  DEFAULT_TRAINING_SET, isTrainingBatchId, isTrainingBatchStoppable, isTrainingSetId, parseTrainingBatchId,
  projectTrainingBatchSteps, type TrainingBatch, type TrainingBatchHistoryPage, type TrainingBatchSnapshot, type TrainingSetId,
} from "@/lib/training-batch";

const ssm = new SSMClient({ region: "us-east-1", maxAttempts: 1 });
const localProfile = process.env.NODE_ENV === "development"
  ? process.env.JUMPSERVE_TRAINING_BATCH_AWS_PROFILE?.trim() || undefined
  : undefined;
const s3 = new S3Client({
  region: "us-east-1",
  profile: localProfile,
  // The dev server can outlive changes to the named profile in the shared AWS files.
  credentials: localProfile ? fromIni({ profile: localProfile, ignoreCache: true }) : undefined,
});

type BatchConfiguration = { ownerId: string; instanceId: string; bucket: string };
type BatchRequest = { ownerId: string; requestedAt: string; dispatch: "requested" | "unconfirmed" | "accepted"; trainingSet?: TrainingSetId };
type ReservedBatch = { id: number; requestedAt: string; trainingSet?: TrainingSetId };
type BatchHistorySource = { kind: "s3"; bucket: string } | { kind: "local"; directory: string };

export class TrainingSetSelectionConflict extends Error {
  constructor() {
    super("This request ID belongs to a different training set. Use a new request ID to start another batch.");
  }
}

function getTrainingBatchBucket() {
  const bucket = process.env.JUMPSERVE_TRAINING_BATCH_BUCKET?.trim();
  return bucket && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ? bucket : null;
}

export function getTrainingBatchHistorySource(): BatchHistorySource | null {
  const bucket = getTrainingBatchBucket();
  if (bucket) return { kind: "s3", bucket };
  const directory = process.env.NODE_ENV === "development" && process.env.JUMPSERVE_LOCAL_TRAINING_BATCH_DIRECTORY?.trim();
  return directory ? { kind: "local", directory } : null;
}

export function getSyntheticBatchConfiguration(): BatchConfiguration | null {
  const ownerId = process.env.JUMPSERVE_SYNTHETIC_BATCH_OWNER_ID?.trim().toLowerCase();
  const instanceId = process.env.JUMPSERVE_SYNTHETIC_BATCH_INSTANCE_ID?.trim();
  const bucket = getTrainingBatchBucket();
  if (!ownerId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(ownerId) ||
      !instanceId || !/^i-[0-9a-f]{17}$/.test(instanceId) ||
      !bucket) return null;
  return { ownerId, instanceId, bucket };
}

const requestPrefix = "requests/";
const requestKey = (id: number) => `${requestPrefix}${id}.json`;
const sequenceKey = "batch-sequence.json";

function isWriteConflict(error: unknown) {
  return error instanceof Error && ["PreconditionFailed", "ConditionalRequestConflict"].includes(error.name);
}

async function reserveBatchId(bucket: string) {
  const abortSignal = AbortSignal.timeout(5_000);
  for (let attempt = 0; attempt < 6; attempt++) {
    const current = await getRecord<number>(bucket, sequenceKey, abortSignal);
    if (current && (!isTrainingBatchId(current.value) || !current.etag)) {
      throw new Error("Invalid training batch sequence.");
    }
    const id = (current?.value ?? 0) + 1;
    if (!isTrainingBatchId(id)) throw new Error("Training batch sequence exhausted.");
    try {
      await s3.send(new PutObjectCommand({
        Bucket: bucket, Key: sequenceKey, Body: JSON.stringify(id), ContentType: "application/json",
        ...(current ? { IfMatch: current.etag } : { IfNoneMatch: "*" }),
      }), { abortSignal });
      return id;
    } catch (error) {
      if (!isWriteConflict(error)) throw error;
    }
  }
  throw new Error("Could not reserve a training batch ID.");
}

function putRecord(bucket: string, key: string, value: unknown, condition?: { IfMatch: string } | { IfNoneMatch: "*" }) {
  return s3.send(new PutObjectCommand({
    Bucket: bucket, Key: key, Body: JSON.stringify(value), ContentType: "application/json", ...condition,
  }), { abortSignal: AbortSignal.timeout(5_000) });
}

async function reserveBatchRequest(bucket: string, ownerId: string, trainingSet: TrainingSetId, requestId?: string): Promise<ReservedBatch> {
  if (requestId === undefined) return { id: await reserveBatchId(bucket), requestedAt: new Date().toISOString(), trainingSet };
  if (!isResearchId(requestId)) throw new Error("Invalid training batch request ID.");
  const key = `${requestPrefix}idempotency/${ownerId}/${requestId.toLowerCase()}.json`;
  const current = await getRecord<ReservedBatch>(bucket, key);
  if (current) return current.value;
  const reservation = { id: await reserveBatchId(bucket), requestedAt: new Date().toISOString(), trainingSet };
  try {
    await putRecord(bucket, key, reservation, { IfNoneMatch: "*" });
    return reservation;
  } catch (error) {
    if (!isWriteConflict(error)) throw error;
    const winner = await getRecord<ReservedBatch>(bucket, key);
    if (winner) return winner.value;
    throw error;
  }
}

export async function requestSyntheticBatchStart(configuration: BatchConfiguration & { trainingSet?: TrainingSetId }, requestId?: string) {
  const { bucket, ownerId, instanceId, trainingSet = DEFAULT_TRAINING_SET } = configuration;
  const reservation = await reserveBatchRequest(bucket, ownerId, trainingSet, requestId);
  const { id, requestedAt } = reservation;
  if ((reservation.trainingSet ?? DEFAULT_TRAINING_SET) !== trainingSet) throw new TrainingSetSelectionConflict();
  if (!isTrainingBatchId(id) || !Number.isFinite(Date.parse(requestedAt))) throw new Error("Invalid training batch reservation.");
  const key = requestKey(id);
  const request = { ownerId, requestedAt, dispatch: "requested", trainingSet } as const;
  let etag;
  try {
    etag = (await putRecord(bucket, key, request, { IfNoneMatch: "*" })).ETag;
  } catch (error) {
    if (requestId === undefined || !isWriteConflict(error)) throw error;
    const existing = await getRecord<BatchRequest>(bucket, key);
    if (!existing || existing.value.ownerId !== ownerId || existing.value.requestedAt !== requestedAt) throw error;
    if ((existing.value.trainingSet ?? DEFAULT_TRAINING_SET) !== trainingSet) throw new TrainingSetSelectionConflict();
    if (existing.value.dispatch === "accepted" || await getRecord<TrainingBatchSnapshot>(bucket, `progress/${id}.json`)) return id;
    etag = existing.etag;
  }
  try {
    const { Command } = await ssm.send(new SendCommandCommand({
      DocumentName: "JumpServeStartTrainingBatchById",
      DocumentVersion: "1",
      Parameters: { BatchId: [String(id)] },
      InstanceIds: [instanceId],
      TimeoutSeconds: 30,
    }), { abortSignal: AbortSignal.timeout(8_000) });
    if (!Command?.CommandId) throw new Error("AWS did not return a batch start receipt.");
  } catch {
    // A command can have reached the coordinator even when its receipt was lost.
    if (requestId === undefined || etag) {
      await putRecord(bucket, key, { ...request, dispatch: "unconfirmed" }, etag ? { IfMatch: etag } : undefined).catch(() => {});
    }
    return id;
  }
  // Concurrent deliveries of this numeric ID share the coordinator's durable request guard.
  if (requestId !== undefined) await putRecord(bucket, key, { ...request, dispatch: "accepted" }).catch(() => {});
  return id;
}

export async function requestSyntheticBatchStop({ instanceId }: BatchConfiguration, id: number) {
  const { Command } = await ssm.send(new SendCommandCommand({
    DocumentName: "JumpServeStopTrainingBatchById",
    DocumentVersion: "1",
    Parameters: { BatchId: [String(id)] },
    InstanceIds: [instanceId],
    TimeoutSeconds: 30,
  }), { abortSignal: AbortSignal.timeout(8_000) });
  if (!Command?.CommandId) throw new Error("AWS did not return a batch stop receipt.");
}

async function getRecord<T>(bucket: string, key: string, abortSignal = AbortSignal.timeout(5_000)) {
  try {
    const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }),
      { abortSignal });
    if (!object.Body) throw new Error("Training batch record is empty.");
    return { value: JSON.parse(await object.Body.transformToString()) as T, etag: object.ETag };
  } catch (error) {
    if (error instanceof Error && error.name === "NoSuchKey") return null;
    throw error;
  }
}

export async function readTrainingBatch(source: BatchHistorySource, id: number, viewerId?: string): Promise<TrainingBatch | null> {
  if (source.kind === "local") {
    const batch = await readLocalTrainingBatch(source.directory, id);
    return batch && viewerId ? { ...batch, canViewAssessmentLinks: true } : batch;
  }
  const { bucket } = source;
  const [requestObject, progressObject] = await Promise.all([
    getRecord<BatchRequest>(bucket, requestKey(id)),
    getRecord<TrainingBatchSnapshot>(bucket, `progress/${id}.json`),
  ]);
  const request = requestObject?.value;
  const snapshot = progressObject?.value;
  if (!request) return null;
  const { requestedAt } = request;
  const requestedSet = isTrainingSetId(request.trainingSet) ? request.trainingSet : DEFAULT_TRAINING_SET;
  if (!snapshot) return {
    id, trainingSet: requestedSet, requestedAt, updatedAt: null, startedAt: null, finishedAt: null, stopPhase: null,
    status: request.dispatch === "unconfirmed" || Date.now() - Date.parse(requestedAt) > 120_000 ? "unconfirmed" : "requested",
    stale: false, versions: { generator: null, verifier: null }, papers: [],
  };
  const { status, updatedAt, startedAt, finishedAt, stopPhase, versions, papers } = snapshot;
  const canViewAssessmentLinks = Boolean(viewerId);
  const canStop = canViewAssessmentLinks && request.ownerId === viewerId && isTrainingBatchStoppable(status) &&
    getSyntheticBatchConfiguration()?.ownerId === viewerId;
  // Legacy coordinators only run Set 1 and first report papers without a set ID.
  const trainingSet = isTrainingSetId(snapshot.trainingSet) ? snapshot.trainingSet
    : papers.length ? DEFAULT_TRAINING_SET : requestedSet;
  return {
    id, trainingSet, requestedAt, status, updatedAt, startedAt, finishedAt, stopPhase,
    ...(snapshot.activityAvailable === true ? { activityAvailable: true } : {}),
    ...(canViewAssessmentLinks ? { canViewAssessmentLinks: true } : {}),
    ...(canStop ? { canStop: true } : {}),
    stale: (status === "preparing" || status === "running") && Date.now() - Date.parse(updatedAt) > 60_000,
    versions: { generator: versions.generator, verifier: versions.verifier },
    papers: papers.map(({ id, fileName, status, assessmentId, score, steps }) => ({
      id, fileName, status, assessmentId: viewerId && isResearchId(assessmentId) ? assessmentId : null,
      score: score ? { earned: score.earned, maximum: score.maximum } : null,
      steps: projectTrainingBatchSteps(steps),
    })),
  };
}

export async function readTrainingBatchActivity(bucket: string, id: number, paperId: string) {
  const [request, progress] = await Promise.all([
    getRecord<BatchRequest>(bucket, requestKey(id)),
    getRecord<TrainingBatchSnapshot>(bucket, `progress/${id}.json`),
  ]);
  if (!request || progress?.value.activityAvailable !== true || !progress.value.papers.some(paper => paper.id === paperId)) {
    return null;
  }
  const activity = await getRecord<unknown>(bucket, `activity/${id}/${paperId}.json`);
  return projectTrainingBatchActivity(activity?.value);
}

async function listCloudBatchIds(bucket: string) {
  const records = [];
  const listings = paginateListObjectsV2({ client: s3, stopOnSameToken: true }, {
    Bucket: bucket, Prefix: requestPrefix,
  }, { abortSignal: AbortSignal.timeout(6_000) });
  for await (const listing of listings) {
    for (const { Key } of listing.Contents ?? []) {
      if (!Key?.startsWith(requestPrefix) || !Key.endsWith(".json")) continue;
      const id = parseTrainingBatchId(Key.slice(requestPrefix.length, -".json".length));
      if (id !== null) records.push(id);
    }
  }
  records.sort((a, b) => b - a);
  return records;
}

export async function listTrainingBatches(source: BatchHistorySource, page: number): Promise<TrainingBatchHistoryPage> {
  const size = 20;
  const start = (page - 1) * size;
  let batches: (TrainingBatch | null)[];
  let count: number;
  if (source.kind === "local") {
    const records = await listLocalTrainingBatches(source.directory);
    count = records.length;
    batches = records.slice(start, start + size);
  } else {
    const records = await listCloudBatchIds(source.bucket);
    count = records.length;
    batches = await Promise.all(records.slice(start, start + size).map(id => readTrainingBatch(source, id)));
  }
  return {
    hasMore: count > start + size,
    batches: batches.filter(batch => batch !== null).map(batch => ({
      id: batch.id, trainingSet: batch.trainingSet, recordedAt: batch.requestedAt ?? batch.startedAt, status: batch.status,
      passed: batch.papers.filter(paper => paper.status === "passed").length,
      total: batch.papers.length,
      papers: batch.papers.map(({ id, fileName, status }) => ({ id, fileName, status })),
    })),
  };
}

export async function loadTrainingBatchHistory(source: BatchHistorySource, page: number) {
  try {
    return await listTrainingBatches(source, page);
  } catch (error) {
    const failure = error as { name?: string; code?: string; $metadata?: { httpStatusCode?: number } } | null;
    const detail = [source.kind, failure?.name, failure?.code, failure?.$metadata?.httpStatusCode]
      .filter(value => typeof value === "number" || (typeof value === "string" && /^[\w-]{1,64}$/.test(value))).join(", ");
    console.warn(`Could not load training batch history (${detail}).`);
    return null;
  }
}
