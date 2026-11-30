"use client";

import { useRouter } from "next/navigation";
import Link from "next/link";
import { useEffect, useRef, useState, useTransition, type FormEvent } from "react";
import { Button } from "@/app/components/ui/button";
import { Input } from "@/app/components/ui/input";
import { requireAccessToken } from "@/lib/browser-auth";
import { isUploadedAssessmentStatus, LOCAL_ASSESSMENT_SOURCE_API, localAssessmentSourcePage, PAPER_UPLOAD_BUCKET, type LocalAssessmentSource, type UploadedAssessmentStatus } from "@/lib/local-assessment-source";
import { researchAssessmentPath } from "@/lib/research-pathways";
import { LOCAL_ASSESSMENT_PDF_MAX_BYTES, paperUploadMetadata } from "@/lib/research-paper-upload";
import { createClient } from "@/lib/supabase/client";
import { useUploadedAssessments } from "./paper-uploads-provider";

async function requestSource(action: "reserve" | "verify" | "start", assessmentId: string, { sha256, byte_count }: LocalAssessmentSource, token: string) {
  const response = await fetch(LOCAL_ASSESSMENT_SOURCE_API, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action, assessment_id: assessmentId, sha256, byte_count }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error ?? "JumpServe could not upload the PDF. Try again.");
  return result;
}

export function LocalAssessmentUpload({ ownerId, hosted = false }: { ownerId: string; hosted?: boolean }) {
  const router = useRouter();
  const { track } = useUploadedAssessments();
  const [pendingNavigation, startNavigation] = useTransition();
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [resume, setResume] = useState("");
  const reservation = useRef<{ id: string; sha256: string } | null>(null);
  const busy = Boolean(progress) || pendingNavigation;

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError("");
    setResume("");
    setProgress("Checking PDF…");
    try {
      const file = new FormData(event.currentTarget).get("paper");
      if (!(file instanceof File)) throw new Error("Choose a PDF to upload.");
      const metadata = await paperUploadMetadata(file, LOCAL_ASSESSMENT_PDF_MAX_BYTES);
      const assessmentId = reservation.current?.sha256 === metadata.sha256 ? reservation.current.id : crypto.randomUUID();
      reservation.current = { id: assessmentId, sha256: metadata.sha256 };
      const token = await requireAccessToken("Sign in with Google to upload a paper.", ownerId);
      const ticket = await requestSource("reserve", assessmentId, metadata, token);
      let uploadError: string | undefined;
      if (ticket.status === "pending") {
        setProgress("Uploading PDF…");
        try {
          const pdf = file.slice(0, file.size, "application/pdf");
          const { error } = await createClient().storage.from(PAPER_UPLOAD_BUCKET)
            .uploadToSignedUrl(ticket.path, ticket.token, pdf, { contentType: "application/pdf", upsert: false });
          uploadError = error?.message;
        } catch {
          uploadError = "Could not reach private PDF storage.";
        }
      }
      setProgress("Verifying PDF…");
      try {
        // A lost response or simultaneous upload can still leave the exact PDF in storage.
        await requestSource("verify", assessmentId, metadata, token);
      } catch (error) {
        throw uploadError ? new Error(`PDF upload could not be confirmed. ${uploadError}`) : error;
      }
      const resumePath = localAssessmentSourcePage(assessmentId);
      let destination = resumePath;
      if (hosted) {
        setProgress("Queuing assessment…");
        setResume(resumePath);
        const result = await requestSource("start", assessmentId, metadata, token);
        if (isUploadedAssessmentStatus(result.status)) track({ assessmentId, ownerId, status: result.status, fileName: file.name });
        if (result.status === "completed") destination = researchAssessmentPath(assessmentId);
      }
      startNavigation(() => router.replace(destination, { scroll: false }));
    } catch (error) {
      setError(error instanceof Error ? error.message : "JumpServe could not upload the PDF. Try again.");
    } finally {
      setProgress("");
    }
  }

  return (
    <form onSubmit={upload} className="max-w-xl space-y-3">
      <label htmlFor="assessment-source-pdf" className="text-sm font-medium">Research paper PDF</label>
      <Input id="assessment-source-pdf" name="paper" type="file" accept=".pdf,application/pdf" required disabled={busy} aria-describedby="assessment-source-hint" />
      <p id="assessment-source-hint" className="text-sm text-muted-foreground">Up to 25 MB. Your upload is private.</p>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={busy}>{hosted ? "Upload and start assessment" : "Upload PDF"}</Button>
        <span role="status" className="text-sm text-muted-foreground">{progress || (pendingNavigation ? "Opening assessment…" : "")}</span>
      </div>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      {error && resume ? <Link href={resume} className="text-sm text-primary underline underline-offset-4">Open uploaded paper</Link> : null}
    </form>
  );
}

export function UploadedAssessmentProgress({ assessmentId, ownerId, source, status, unavailable }: {
  assessmentId: string;
  ownerId: string;
  source: LocalAssessmentSource | null;
  status: UploadedAssessmentStatus | null;
  unavailable: boolean;
}) {
  const router = useRouter();
  const { runs, track } = useUploadedAssessments();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const notice = runs.find(run => run.assessmentId === assessmentId && run.ownerId === ownerId);
  const currentStatus = notice?.status ?? status;
  const refresh = unavailable && !notice;

  useEffect(() => {
    if (status) track({ assessmentId, ownerId, status });
  }, [assessmentId, ownerId, status, track]);

  useEffect(() => {
    if (currentStatus === "completed") router.replace(researchAssessmentPath(assessmentId));
  }, [assessmentId, currentStatus, router]);

  useEffect(() => {
    if (!refresh) return;
    const interval = window.setInterval(() => {
      if (!document.hidden) router.refresh();
    }, 5000);
    return () => window.clearInterval(interval);
  }, [refresh, router]);

  async function start() {
    if (!source || starting) return;
    setStarting(true);
    setError("");
    try {
      const token = await requireAccessToken("Sign in with Google to start the assessment.", ownerId);
      const result = await requestSource("start", assessmentId, source, token);
      if (isUploadedAssessmentStatus(result.status)) track({ assessmentId, ownerId, status: result.status });
      else router.refresh();
    } catch (error) {
      setError(error instanceof Error ? error.message : "JumpServe could not start the assessment. Try again.");
    } finally {
      setStarting(false);
    }
  }

  if (currentStatus === "failed") return <p role="alert" className="text-sm text-destructive">
    The assessment could not be completed. Upload the paper again to start a new run.
  </p>;
  if (refresh || (notice?.dismissed && notice.unavailable)) return <p role="status" className="text-sm text-muted-foreground">Assessment progress is temporarily unavailable. Retrying…</p>;
  if (currentStatus === "completed") return null;
  if (currentStatus === "queued" || currentStatus === "running") return <p role="status" className="text-sm text-muted-foreground">
    {!notice || notice.dismissed ? currentStatus === "queued" ? "Queued for an EC2 worker. " : "A virtual machine has been started to assess this paper. " : null}
    You can close this page and return later.
  </p>;
  return source ? <div className="space-y-2">
    <Button onClick={start} disabled={starting}>{starting ? "Queuing assessment…" : "Start assessment"}</Button>
    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
  </div> : null;
}
