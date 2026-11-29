"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/app/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/app/components/ui/select";
import { SYNTHETIC_BATCH_START_PATH, TRAINING_BATCH_PATH } from "@/lib/test-modules";
import { DEFAULT_TRAINING_SET, isTrainingBatchId, isTrainingSetId, trainingSetLabels, type TrainingSetId } from "@/lib/training-batch";
import { ResearchHeader } from "./header";
import { TrainingBatchLaunchGraphic } from "./training-batch-launch-graphic";

export function StartSyntheticBatch({ title, disabled }: { title: string; disabled: boolean }) {
  const router = useRouter();
  const pending = useRef(false);
  const [trainingSet, setTrainingSet] = useState<TrainingSetId>(DEFAULT_TRAINING_SET);
  const [status, setStatus] = useState<"idle" | "pending" | "unconfirmed">("idle");
  const isStarting = status === "pending";

  async function start() {
    if (disabled || pending.current) return;
    pending.current = true;
    setStatus("pending");
    try {
      const response = await fetch(SYNTHETIC_BATCH_START_PATH, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trainingSet }),
      });
      const data = response.status === 202 ? await response.json() : null;
      if (isTrainingBatchId(data?.batchId)) {
        router.push(`${TRAINING_BATCH_PATH}/${data.batchId}`);
        return;
      }
      throw new Error("Missing batch ID");
    } catch {
      pending.current = false;
      setStatus("unconfirmed");
    }
  }

  return <div className="space-y-3">
    <ResearchHeader title={title} showModuleLabel={false} actions={
      <div className="flex shrink-0 flex-col items-end gap-2 sm:flex-row sm:items-center">
        <Select value={trainingSet} items={trainingSetLabels} disabled={disabled || isStarting}
          onValueChange={value => { if (isTrainingSetId(value)) setTrainingSet(value); }}>
          <SelectTrigger size="sm" aria-label="Training set"><SelectValue /></SelectTrigger>
          <SelectContent>
            {Object.entries(trainingSetLabels).map(([id, label]) => <SelectItem key={id} value={id}>{label}</SelectItem>)}
          </SelectContent>
        </Select>
        <Button className="disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100" type="button" size="sm"
          onClick={start} disabled={disabled || isStarting}>
          {isStarting ? "Requesting start…" : "Start synthetic batch"}
        </Button>
      </div>
    } />
    {isStarting ? <div role="status" className="text-center text-sm text-muted-foreground">
      <TrainingBatchLaunchGraphic />
      <p>Waiting for the AWS coordinator</p>
    </div> : null}
    {status === "unconfirmed" ? <p role="alert" className="text-sm">The batch start request could not be confirmed.</p> : null}
  </div>;
}
