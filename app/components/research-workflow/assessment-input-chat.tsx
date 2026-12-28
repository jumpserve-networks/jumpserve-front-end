"use client";

import { Paperclip, Send, X } from "lucide-react";
import Link from "next/link";
import { useId, useRef, useState, type FormEvent } from "react";
import { Button } from "@/app/components/ui/button";
import { Textarea } from "@/app/components/ui/textarea";
import type { AssessmentDependency } from "@/lib/assessment-dependencies";
import { MAX_CLARIFICATION_LENGTH, MAX_MATERIAL_BYTES, MAX_MATERIAL_CLAIMS } from "@/lib/assessment-materials";
import { localAssessmentSourcePage } from "@/lib/local-assessment-source";
import { AssessmentFollowUpClaims, useAssessmentFollowUp } from "./assessment-follow-up";

export type PendingAssessmentInputs = { claims: AssessmentDependency[]; canProvide: boolean; followUpId?: string };

type InputReply = { note: string; fileName?: string };

const startPrompt = "Start the follow-up assessment";
// Match a standalone instruction from the owner. Quoted commands and questions are ordinary replies.
const startInstruction = /^(?:please +)?(?:start|run|launch) +(?:(?:a|the) +)?follow[- ]up(?: +assessment)?(?: +(?:now|please))?[.!]?$/i;

export function AssessmentInputChat({ assessmentId, ownerId, claims, canProvide, followUpId }: PendingAssessmentInputs & {
  assessmentId: string;
  ownerId: string;
}) {
  const id = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState("");
  const [attachment, setAttachment] = useState<File>();
  const [replies, setReplies] = useState<InputReply[]>([]);
  const [supportingFile, setSupportingFile] = useState<File>();
  const [replyError, setReplyError] = useState("");
  const { busy, error, edit, submit } = useAssessmentFollowUp(assessmentId, ownerId, "private");
  const [followUp, setFollowUp] = useState<{ assessmentId: string; request: string }>();
  const notes = replies.map(reply => reply.note).filter(Boolean).join("\n\n");
  const hasInputs = Boolean(notes || supportingFile);
  const groups = new Map<string, { guidance: string; summaries: Set<string> }>();

  for (const { title, guidance, summary } of claims) {
    const group = groups.get(title) ?? { guidance, summaries: new Set<string>() };
    if (summary) group.summaries.add(summary);
    groups.set(title, group);
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canProvide || busy || followUp) return;
    const note = message.trim();
    if (!note && !attachment) {
      setReplyError("Write a reply or attach a file.");
      return;
    }
    if (attachment && (attachment.size < 1 || attachment.size > MAX_MATERIAL_BYTES)) {
      setReplyError("Choose a supporting file up to 32 MB.");
      return;
    }
    const wantsFollowUp = startInstruction.test(note);
    if (!wantsFollowUp && [notes, note].filter(Boolean).join("\n\n").length > MAX_CLARIFICATION_LENGTH) {
      setReplyError(`The replies can contain up to ${MAX_CLARIFICATION_LENGTH.toLocaleString()} characters in total.`);
      return;
    }
    setReplyError("");
    setMessage("");
    if (attachment) {
      setSupportingFile(attachment);
      clearAttachment();
    }
    if (!wantsFollowUp || attachment) {
      edit();
      setReplies(history => [...history, { note: wantsFollowUp ? "" : note, fileName: attachment?.name }]);
    }
    if (wantsFollowUp) await startFollowUp(event.currentTarget, attachment ?? supportingFile, note);
  }

  async function startFollowUp(formElement: HTMLFormElement, file: File | undefined, request: string) {
    if (!canProvide || busy || followUp) return;
    if (!notes && !file) {
      setReplyError("Send a note or attach a file before starting the follow-up.");
      return;
    }
    setReplyError("");
    const form = new FormData(formElement);
    form.set("materials-clarification", notes);
    if (file) form.set("materials-file", file);
    else form.delete("materials-file");
    if (claims.length <= MAX_MATERIAL_CLAIMS) {
      for (const claim of claims) form.append("claim", claim.id);
    }
    const result = await submit(form);
    if (result) setFollowUp({ assessmentId: result.assessmentId, request });
  }

  function clearAttachment() {
    if (fileInput.current) fileInput.current.value = "";
    setAttachment(undefined);
    setReplyError("");
  }

  const trackedFollowUp = followUp?.assessmentId ?? followUpId;
  const visibleReplies = followUp ? [...replies, { note: followUp.request }] : replies;
  return <section className="space-y-4" aria-labelledby={`${id}-heading`}>
    <h3 id={`${id}-heading`} className="font-semibold">Waiting for required inputs</h3>
    <div role="log" aria-label="Conversation with JumpServe" className="space-y-3">
      <div className="max-w-2xl space-y-2 rounded-2xl rounded-tl-sm bg-muted/70 p-4 text-sm">
        <p className="font-semibold">JumpServe</p>
        <p>I saved the work so far. {canProvide
          ? "Can you send what’s missing so I can continue?"
          : "I’m waiting for the items below before I can continue."}</p>
        <ul className="space-y-3">
          {[...groups].map(([title, { guidance, summaries }]) => <li key={title} className="space-y-1">
            <p className="font-medium">{title}</p>
            <p>{guidance}</p>
            {summaries.size ? <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
              {[...summaries].map(summary => <li key={summary}>{summary}</li>)}
            </ul> : null}
          </li>)}
        </ul>
      </div>
      {visibleReplies.map((reply, index) => <div key={index} className="ml-auto w-fit max-w-[90%] space-y-1 rounded-2xl rounded-tr-sm bg-primary/10 p-4 text-sm">
        <p className="font-semibold">You</p>
        {reply.note ? <p className="whitespace-pre-wrap break-words">{reply.note}</p> : null}
        {reply.fileName ? <p className="flex items-center gap-2 break-all"><Paperclip className="size-4 shrink-0" aria-hidden="true" />{reply.fileName}</p> : null}
      </div>)}
      {hasInputs || followUp ? (
        <div className="w-fit max-w-2xl space-y-1 rounded-2xl rounded-tl-sm bg-muted/70 p-4 text-sm">
          <p className="font-semibold">JumpServe</p>
          {followUp ? <p>I started a private follow-up assessment with your inputs.</p>
            : <p>I have your inputs for this session. Say “{startPrompt}” when you’re ready to run it.</p>}
        </div>
      ) : null}
    </div>
    {canProvide && !followUp ? <form onSubmit={send} noValidate className="space-y-3" aria-label="Reply to JumpServe">
      <fieldset disabled={busy} className="space-y-3">
        <div className="space-y-2">
          <label htmlFor={`${id}-reply`} className="sr-only">Your reply</label>
          <Textarea id={`${id}-reply`} name="materials-clarification" value={message} onChange={event => {
            setMessage(event.currentTarget.value);
            setReplyError("");
          }} rows={2} maxLength={MAX_CLARIFICATION_LENGTH}
            placeholder="Write a reply or attach a file…" onKeyDown={event => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }} />
          <input ref={fileInput} type="file" name="materials-file" hidden aria-label="Supporting file"
            onChange={event => {
              setAttachment(event.currentTarget.files?.[0]);
              setReplyError("");
            }} />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => fileInput.current?.click()}>
              <Paperclip aria-hidden="true" /> Attach file
            </Button>
            <span className="text-xs text-muted-foreground">One file up to 32 MB</span>
          </div>
          {attachment ? <div className="flex w-fit max-w-full items-center gap-1 rounded-md bg-muted px-2 py-1 text-sm">
            <span className="min-w-0 break-all">{attachment.name}</span>
            <Button type="button" variant="ghost" size="icon-xs" aria-label="Remove attachment" onClick={clearAttachment}><X aria-hidden="true" /></Button>
          </div> : null}
          {supportingFile ? <div className="flex w-fit max-w-full items-center gap-1 rounded-md bg-muted px-2 py-1 text-sm">
            <span className="min-w-0 break-all">File for follow-up · {supportingFile.name}</span>
            <Button type="button" variant="ghost" size="icon-xs" aria-label="Remove file from follow-up" onClick={() => {
              setSupportingFile(undefined);
              edit();
            }}><X aria-hidden="true" /></Button>
          </div> : null}
        </div>
        {claims.length > MAX_MATERIAL_CLAIMS ? <div onChange={edit}>
          <AssessmentFollowUpClaims claims={claims} disabled={busy} />
        </div> : null}
        {replyError || error ? <p role="alert" className="break-words text-sm text-destructive">{replyError || error}</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" disabled={busy}><Send aria-hidden="true" /> Send reply</Button>
          {hasInputs ? <Button type="button" variant="outline" size="sm" disabled={busy || Boolean(message.trim() || attachment)}
            onClick={event => {
              if (event.currentTarget.form) void startFollowUp(event.currentTarget.form, supportingFile, startPrompt);
            }}>{busy ? "Starting follow-up…" : startPrompt}</Button> : null}
        </div>
      </fieldset>
    </form> : null}
    {trackedFollowUp ? <Link href={localAssessmentSourcePage(trackedFollowUp)}
      className="inline-block text-sm text-primary underline underline-offset-4">View follow-up assessment</Link> : null}
  </section>;
}
