"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Badge } from "@/app/components/ui/badge";
import { Button } from "@/app/components/ui/button";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/app/components/ui/table";
import { LocalDateTime } from "@/app/components/user-preferences";
import { requireAccessToken } from "@/lib/browser-auth";
import { IN_PROGRESS_ASSESSMENTS_API, localAssessmentSourcePage, type InProgressAssessment } from "@/lib/local-assessment-source";
import { NEW_ASSESSMENT_PATH } from "@/lib/test-modules";
import { useUploadedAssessments } from "./paper-uploads-provider";

export function InProgressAssessments({ userId }: { userId: string }) {
  const { runs } = useUploadedAssessments();
  const [assessments, setAssessments] = useState<InProgressAssessment[] | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function refresh() {
      if (!document.hidden) {
        try {
          const token = await requireAccessToken("Sign in to view your assessments in progress.", userId);
          signal.throwIfAborted();
          const response = await fetch(IN_PROGRESS_ASSESSMENTS_API, {
            headers: { Authorization: `Bearer ${token}` },
            cache: "no-store",
            signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          });
          if (!response.ok) throw new Error("Assessments in progress are unavailable.");
          const data = await response.json();
          if (!Array.isArray(data?.assessments)) throw new Error("Invalid assessment list.");
          if (!signal.aborted) {
            setAssessments(data.assessments);
            setUnavailable(false);
          }
        } catch {
          if (!signal.aborted) setUnavailable(true);
        }
      }
      if (!signal.aborted) timer = window.setTimeout(refresh, 10_000);
    }
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [userId, revision]);

  const fileNames = new Map(runs.filter(run => run.ownerId === userId).map(run => [run.assessmentId, run.fileName]));

  return <div className="space-y-3">
    {unavailable ? <div role="alert" className="content-panel space-y-3 rounded-lg border p-4 text-sm">
      <p>{assessments?.length ? "Assessment status could not be refreshed. The list may be out of date." : "Assessments in progress are temporarily unavailable."}</p>
      <Button variant="outline" onClick={() => setRevision(value => value + 1)}>Try again</Button>
    </div> : null}
    {assessments === null && !unavailable ? <p role="status">Loading assessments in progress…</p> : null}
    {assessments?.length ? <div className="content-panel rounded-lg border">
      <Table>
        <TableCaption className="sr-only">In Progress Assessments</TableCaption>
        <TableHeader><TableRow>
          <TableHead scope="col">Assessment</TableHead>
          <TableHead scope="col">Status</TableHead>
          <TableHead scope="col">Requested</TableHead>
        </TableRow></TableHeader>
        <TableBody>{assessments.map(assessment => {
          const id = assessment.assessment_id;
          const fileName = fileNames.get(id);
          return <TableRow key={id}>
            <TableCell className="whitespace-normal">
              <Link className="break-all font-semibold underline" href={localAssessmentSourcePage(id)} prefetch={false}>{fileName ?? id}</Link>
              {fileName ? <p className="break-all text-xs text-muted-foreground">{id}</p> : null}
            </TableCell>
            <TableCell><Badge variant="secondary">{assessment.status === "queued" ? "Queued" : "Running"}</Badge></TableCell>
            <TableCell className="whitespace-normal"><LocalDateTime value={assessment.requested_at} /></TableCell>
          </TableRow>;
        })}</TableBody>
      </Table>
    </div> : assessments && !unavailable ? <section className="content-panel space-y-3 rounded-lg border p-5">
      <h2 className="font-semibold">You have no assessments in progress</h2>
      <Link className="text-sm underline" href={NEW_ASSESSMENT_PATH}>Assess a paper</Link>
    </section> : null}
  </div>;
}
