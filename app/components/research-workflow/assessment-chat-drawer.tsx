"use client";

import Link from "next/link";
import { lazy, Suspense, useState } from "react";
import { Button } from "@/app/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/app/components/ui/sheet";
import { useUserPreferences } from "@/app/components/user-preferences";
import { assessmentChatDrawerPath, assessmentChatQuestions, type AssessmentChatStep } from "@/lib/assessment-chat";

const ChatPanel = lazy(() => import("../chat-panel").then(module => ({ default: module.ChatPanel })));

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
      {user?.userId ? <Suspense fallback={<p role="status" className="p-4 text-muted-foreground">Loading chat…</p>}>
        <ChatPanel key={user.userId} assessment={{ assessmentId, step, userId: user.userId }}
          initialMessage={assessmentChatQuestions[step]} embedded />
      </Suspense> : user?.loading ? <p role="status" className="p-4 text-muted-foreground">Checking sign-in…</p>
        : <div className="p-4">
          <Button nativeButton={false} render={<Link href={signIn} prefetch={false} />}>Sign in with Google to chat</Button>
        </div>}
    </SheetContent>
  </Sheet>;
}
