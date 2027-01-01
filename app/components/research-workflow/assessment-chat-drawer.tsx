"use client";

import Link from "next/link";
import { Sparkles } from "lucide-react";
import { createContext, lazy, Suspense, useContext, useEffect, useState, type ReactNode } from "react";
import { Button } from "@/app/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/app/components/ui/sheet";
import { useUserPreferences } from "@/app/components/user-preferences";
import { ASSESSMENT_CHAT_QUESTION_LIMIT, assessmentChatDrawerPath, loadAssessmentChatPrompt, type AssessmentChatContext, type AssessmentChatDraft, type AssessmentChatStep } from "@/lib/assessment-chat";
import { requireAccessToken } from "@/lib/browser-auth";

const ChatPanel = lazy(() => import("../chat-panel").then(module => ({ default: module.ChatPanel })));
const ClaimDraftContext = createContext<((draft: AssessmentChatDraft) => void) | null>(null);
type Claim = { id: string; page: number; claim: string };

function claimDraft(claim: Claim): AssessmentChatDraft {
  const question = `What does claim ${claim.id} on PDF page ${claim.page} mean, and what evidence would support it?`;
  const text = `${question}\n\nClaim: ${claim.claim}`;
  return { claimId: claim.id, text: text.length <= ASSESSMENT_CHAT_QUESTION_LIMIT ? text : question };
}

export function AssessmentChatTrigger() {
  return <SheetTrigger render={<Button type="button" variant="outline" size="sm" />}>
    <Sparkles aria-hidden="true" className="text-primary" />
    Chat with AI
  </SheetTrigger>;
}

export function ClaimChatTrigger({ claim }: { claim: Claim }) {
  const setDraft = useContext(ClaimDraftContext);
  if (!setDraft) return null;
  const label = `Ask AI about claim ${claim.id}`;
  return <SheetTrigger render={<Button type="button" variant="ghost" size="icon-sm" className="shrink-0 text-primary" />}
    aria-label={label} title={label} onClick={() => setDraft(claimDraft(claim))}>
    <Sparkles aria-hidden="true" />
  </SheetTrigger>;
}

function AssessmentChat({ assessmentId, step, userId, draft }: AssessmentChatContext & { draft?: AssessmentChatDraft }) {
  const [prompt, setPrompt] = useState<string | null>();
  useEffect(() => {
    if (draft) return;
    const request = new AbortController();
    void requireAccessToken("Sign in to chat about this assessment.", userId)
      .then(token => loadAssessmentChatPrompt(step, token, request.signal))
      .catch(() => null)
      .then(value => {
        if (!request.signal.aborted) setPrompt(value);
      });
    return () => request.abort();
  }, [step, userId, draft]);

  if (prompt === undefined && !draft) {
    return <p role="status" className="p-4 text-muted-foreground">Loading suggested prompt…</p>;
  }
  return <>
    {prompt === null && !draft ? <p role="status" className="shrink-0 px-4 pt-3 text-sm text-muted-foreground">
      The suggested prompt is unavailable. You can write your own question.
    </p> : null}
    <ChatPanel assessment={{ assessmentId, step, userId }} initialMessage={prompt ?? ""} draft={draft} />
  </>;
}

export function AssessmentChatDrawer({ assessmentId, step, defaultOpen = false, available = true, initialClaim, children }: {
  assessmentId: string;
  step: AssessmentChatStep;
  defaultOpen?: boolean;
  available?: boolean;
  initialClaim?: Claim;
  children: ReactNode;
}) {
  const user = useUserPreferences();
  const [hasOpened, setHasOpened] = useState(defaultOpen);
  const [draft, setDraft] = useState(() => initialClaim ? claimDraft(initialClaim) : undefined);
  const signIn = `/login?${new URLSearchParams({ next: assessmentChatDrawerPath(assessmentId, step, draft?.claimId) })}`;

  return <Sheet defaultOpen={available && defaultOpen} onOpenChange={open => { if (open) setHasOpened(true); }}>
    <ClaimDraftContext.Provider value={available ? setDraft : null}>{children}</ClaimDraftContext.Provider>
    {available ? <SheetContent side="right" keepMounted={hasOpened} className="gap-0 overflow-hidden data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
      <SheetHeader className="shrink-0 border-b pr-14">
        <SheetTitle>Chat with AI</SheetTitle>
        <SheetDescription>{step === "breakdown" ? "Ask about the paper’s claims and the evidence that would support them."
          : "Ask about saved experiments, code, or results. Assessment owners can also ask about archived run evidence."}</SheetDescription>
      </SheetHeader>
      {user?.userId ? (hasOpened ? <Suspense fallback={<p role="status" className="p-4 text-muted-foreground">Loading chat…</p>}>
        <AssessmentChat key={user.userId} assessmentId={assessmentId} step={step} userId={user.userId} draft={draft} />
      </Suspense> : null) : user?.loading ? <p role="status" className="p-4 text-muted-foreground">Checking sign-in…</p>
        : <div className="p-4">
          <Button nativeButton={false} render={<Link href={signIn} prefetch={false} />}>Sign in with Google to chat</Button>
        </div>}
    </SheetContent> : null}
  </Sheet>;
}
