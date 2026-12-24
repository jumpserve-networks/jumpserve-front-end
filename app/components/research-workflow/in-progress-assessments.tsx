"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/app/components/ui/badge";
import { Button } from "@/app/components/ui/button";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/app/components/ui/table";
import { LocalDateTime } from "@/app/components/user-preferences";
import { requireAccessToken } from "@/lib/browser-auth";
import { IN_PROGRESS_ASSESSMENTS_API, localAssessmentSourcePage, readUploadedPaperTitle, type PublicInProgressAssessment } from "@/lib/local-assessment-source";
import { NEW_ASSESSMENT_PATH } from "@/lib/test-modules";
import { useUploadedAssessments } from "./paper-uploads-provider";

export function useInProgressPaperTitles(assessmentIds: string, userId?: string, publicOnly = false) {
  const [titles, setTitles] = useState<Record<string, string | null>>({});
  const resolved = useRef(new Set<string>());
  useEffect(() => {
    if (!assessmentIds || (!publicOnly && !userId)) return;
    const pending = assessmentIds.split(",").filter(id => !resolved.current.has(id));
    if (!pending.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    let next = 0;
    async function readTitles() {
      const token = publicOnly ? null : await requireAccessToken("Sign in to view your assessment titles.", userId).catch(() => null);
      async function worker() {
        while (!signal.aborted && next < pending.length) {
          const id = pending[next++];
          const title = (publicOnly || token) ? await readUploadedPaperTitle(id, token, signal).catch(() => null) : null;
          if (signal.aborted) return;
          resolved.current.add(id);
          setTitles(previous => ({ ...previous, [id]: title }));
        }
      }
      await Promise.all([worker(), worker()]);
    }
    void readTitles();
    return () => controller.abort();
  }, [assessmentIds, userId, publicOnly]);
  return titles;
}

export function InProgressAssessments({ userId }: { userId?: string }) {
  const { runs } = useUploadedAssessments();
  const [assessments, setAssessments] = useState<PublicInProgressAssessment[] | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [revision, setRevision] = useState(0);
  const titles = useInProgressPaperTitles(assessments?.map(assessment => assessment.assessment_id).join(",") ?? "", undefined, true);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function refresh() {
      if (!document.hidden) {
        try {
          const token = userId ? await requireAccessToken("Sign in to view your assessment progress.", userId).catch(() => null) : null;
          signal.throwIfAborted();
          const response = await fetch(`${IN_PROGRESS_ASSESSMENTS_API}?scope=public`, {
            headers: token ? { Authorization: `Bearer ${token}` } : undefined,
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
          <TableHead scope="col">Research paper</TableHead>
          <TableHead scope="col">Status</TableHead>
          <TableHead scope="col">Initiated by</TableHead>
          <TableHead scope="col">Requested</TableHead>
        </TableRow></TableHeader>
        <TableBody>{assessments.map(assessment => {
          const id = assessment.assessment_id;
          const label = titles[id] ?? fileNames.get(id) ?? (titles[id] === null ? "Paper title unavailable" : "Reading paper title…");
          return <TableRow key={id}>
            <TableCell className="whitespace-normal">
              {assessment.can_view_progress
                ? <Link className="break-words font-semibold underline" href={localAssessmentSourcePage(id)} prefetch={false}>{label}</Link>
                : <span className="break-words font-semibold">{label}</span>}
            </TableCell>
            <TableCell><Badge variant="secondary">{assessment.status === "awaiting_extension" ? "Paused" :
              assessment.status === "queued" ? "Queued" : "Running"}</Badge></TableCell>
            <TableCell className="whitespace-normal">{assessment.initiated_by ?? "Name unavailable"}</TableCell>
            <TableCell className="whitespace-normal"><LocalDateTime value={assessment.requested_at} /></TableCell>
          </TableRow>;
        })}</TableBody>
      </Table>
    </div> : assessments && !unavailable ? <section className="content-panel space-y-3 rounded-lg border p-5">
      <h2 className="font-semibold">No public assessments in progress</h2>
      <Link className="text-sm underline" href={NEW_ASSESSMENT_PATH}>Assess a paper</Link>
    </section> : null}
  </div>;
}
