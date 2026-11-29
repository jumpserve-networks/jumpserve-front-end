"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/app/components/ui/badge";
import { Button } from "@/app/components/ui/button";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/app/components/ui/table";
import { LocalDateTime } from "@/app/components/user-preferences";
import { requireAccessToken } from "@/lib/browser-auth";
import { IN_PROGRESS_ASSESSMENTS_API, LOCAL_ASSESSMENT_SOURCE_API, localAssessmentSourcePage, type InProgressAssessment } from "@/lib/local-assessment-source";
import { NEW_ASSESSMENT_PATH } from "@/lib/test-modules";
import { useUploadedAssessments } from "./paper-uploads-provider";

function useInProgressPaperTitles(assessmentIds: string, userId: string) {
  const [titles, setTitles] = useState<Record<string, string | null>>({});
  const resolved = useRef(new Set<string>());
  useEffect(() => {
    if (!assessmentIds) return;
    const pending = assessmentIds.split(",").filter(id => !resolved.current.has(id));
    if (!pending.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    let next = 0;
    async function readTitles() {
      const token = await requireAccessToken("Sign in to view your assessment titles.", userId).catch(() => null);
      async function worker() {
        while (!signal.aborted && next < pending.length) {
          const id = pending[next++];
          let title: string | null = null;
          if (token) {
            try {
              const query = new URLSearchParams({ action: "title", assessment_id: id });
              const response = await fetch(`${LOCAL_ASSESSMENT_SOURCE_API}?${query}`, {
                headers: { Authorization: `Bearer ${token}` },
                cache: "no-store",
                signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
              });
              if (response.ok) {
                const data = await response.json();
                if (typeof data?.title === "string" && data.title.trim()) title = data.title;
              }
            } catch { /* Bibliography failures should leave the run visible. */ }
          }
          if (signal.aborted) return;
          resolved.current.add(id);
          setTitles(previous => ({ ...previous, [id]: title }));
        }
      }
      await Promise.all([worker(), worker()]);
    }
    void readTitles();
    return () => controller.abort();
  }, [assessmentIds, userId]);
  return titles;
}

export function InProgressAssessments({ userId }: { userId: string }) {
  const { runs } = useUploadedAssessments();
  const [assessments, setAssessments] = useState<InProgressAssessment[] | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [revision, setRevision] = useState(0);
  const titles = useInProgressPaperTitles(assessments?.map(assessment => assessment.assessment_id).join(",") ?? "", userId);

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
          <TableHead scope="col">Research paper</TableHead>
          <TableHead scope="col">Status</TableHead>
          <TableHead scope="col">Requested</TableHead>
        </TableRow></TableHeader>
        <TableBody>{assessments.map(assessment => {
          const id = assessment.assessment_id;
          const label = titles[id] ?? fileNames.get(id) ?? (titles[id] === null ? "Paper title unavailable" : "Reading paper title…");
          return <TableRow key={id}>
            <TableCell className="whitespace-normal">
              <Link className="break-words font-semibold underline" href={localAssessmentSourcePage(id)} prefetch={false}>{label}</Link>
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
