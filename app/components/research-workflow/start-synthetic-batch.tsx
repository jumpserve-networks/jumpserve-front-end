"use client";

import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/app/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/app/components/ui/dialog";
import { SYNTHETIC_BATCH_START_PATH, TRAINING_BATCH_PATH } from "@/lib/test-modules";
import { isTrainingBatchId, isTrainingSetId, trainingSetLabels, type TrainingSetId } from "@/lib/training-batch";
import { ResearchHeader } from "./header";
import { TrainingBatchLaunchGraphic } from "./training-batch-launch-graphic";

const trainingSets = Object.keys(trainingSetLabels).filter(isTrainingSetId);

export function StartSyntheticBatch({ title, disabled }: { title: string; disabled: boolean }) {
  const router = useRouter();
  const pending = useRef(false);
  const [choosing, setChoosing] = useState(false);
  const [status, setStatus] = useState<"idle" | "pending" | "unconfirmed">("idle");
  const isStarting = status === "pending";

  async function start(trainingSet: TrainingSetId) {
    if (disabled || pending.current) return;
    pending.current = true;
    setChoosing(false);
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

  return <Dialog open={choosing} onOpenChange={setChoosing}>
    <div className="space-y-3">
      <ResearchHeader title={title} showModuleLabel={false} actions={
        <DialogPrimitive.Trigger disabled={disabled || isStarting} render={
          <Button className="self-center disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100" type="button" size="sm" />
        }>
          {isStarting ? "Requesting start…" : "Start synthetic batch"}
        </DialogPrimitive.Trigger>
      } />
      {isStarting ? <div role="status" className="text-center text-sm text-muted-foreground">
        <TrainingBatchLaunchGraphic />
        <p>Waiting for the AWS coordinator</p>
      </div> : null}
      {status === "unconfirmed" ? <p role="alert" className="text-sm">The batch start request could not be confirmed.</p> : null}
    </div>
    <DialogContent className="content-panel gap-4 rounded-lg border">
      <div className="space-y-2 pr-8">
        <DialogTitle className="text-lg">Choose a training set</DialogTitle>
        <DialogDescription>The batch runs the Generator and Verifier on every paper in the set.</DialogDescription>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {trainingSets.map(id => <Button key={id} type="button" variant="outline" disabled={disabled || isStarting}
          onClick={() => void start(id)}>Start {trainingSetLabels[id]}</Button>)}
      </div>
    </DialogContent>
  </Dialog>;
}
