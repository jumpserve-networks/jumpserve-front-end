"use client";

import Link from "next/link";
import { lazy, Suspense, useEffect, useState } from "react";
import { Button } from "@/app/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/app/components/ui/sheet";
import { useUserPreferences } from "@/app/components/user-preferences";
import { assessmentChatDrawerPath, loadAssessmentChatPrompt, type AssessmentChatContext, type AssessmentChatStep } from "@/lib/assessment-chat";
import { requireAccessToken } from "@/lib/browser-auth";

const ChatPanel = lazy(() => import("../chat-panel").then(module => ({ default: module.ChatPanel })));

function AssessmentChat({ assessmentId, step, userId }: AssessmentChatContext) {
  const [prompt, setPrompt] = useState<string | null>();
  useEffect(() => {
    const request = new AbortController();
    void requireAccessToken("Sign in to chat about this assessment.", userId)
      .then(token => loadAssessmentChatPrompt(step, token, request.signal))
      .catch(() => null)
      .then(value => {
        if (!request.signal.aborted) setPrompt(value);
      });
    return () => request.abort();
  }, [step, userId]);

  if (prompt === undefined) {
    return <p role="status" className="p-4 text-muted-foreground">Loading suggested prompt…</p>;
  }
  return <>
    {prompt === null ? <p role="status" className="shrink-0 px-4 pt-3 text-sm text-muted-foreground">
      The suggested prompt is unavailable. You can write your own question.
    </p> : null}
    <ChatPanel assessment={{ assessmentId, step, userId }} initialMessage={prompt ?? ""} embedded />
  </>;
}

export function AssessmentChatDrawer({ assessmentId, step, defaultOpen = false }: {
  assessmentId: string;
  step: AssessmentChatStep;
  defaultOpen?: boolean;
}) {
  const user = useUserPreferences();
  const [hasOpened, setHasOpened] = useState(defaultOpen);
  const signIn = `/login?${new URLSearchParams({ next: assessmentChatDrawerPath(assessmentId, step) })}`;

  return <Sheet defaultOpen={defaultOpen} onOpenChange={open => { if (open) setHasOpened(true); }}>
    <SheetTrigger render={<Button type="button" variant="outline" size="sm" />}>Chat with AI</SheetTrigger>
    <SheetContent side="right" keepMounted={hasOpened} className="gap-0 overflow-hidden data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
      <SheetHeader className="shrink-0 border-b pr-14">
        <SheetTitle>Chat with AI</SheetTitle>
        <SheetDescription>{step === "upload" ? "Chat uses the saved paper details." : "Chat uses the saved evidence from this step."}</SheetDescription>
      </SheetHeader>
      {user?.userId ? (hasOpened ? <Suspense fallback={<p role="status" className="p-4 text-muted-foreground">Loading chat…</p>}>
        <AssessmentChat key={user.userId} assessmentId={assessmentId} step={step} userId={user.userId} />
      </Suspense> : null) : user?.loading ? <p role="status" className="p-4 text-muted-foreground">Checking sign-in…</p>
        : <div className="p-4">
          <Button nativeButton={false} render={<Link href={signIn} prefetch={false} />}>Sign in with Google to chat</Button>
        </div>}
    </SheetContent>
  </Sheet>;
}
