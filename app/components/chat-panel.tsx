"use client";

import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Button } from "@/app/components/ui/button";
import { Textarea } from "@/app/components/ui/textarea";
import { requireAccessToken } from "@/lib/browser-auth";
import {
  ASSESSMENT_CHAT_ANSWER_LIMIT,
  ASSESSMENT_CHAT_MAX_MESSAGES,
  ASSESSMENT_CHAT_QUESTION_LIMIT,
  sendAssessmentMessage,
  type AssessmentChatContext,
  type AssessmentChatDraft,
  type AssessmentChatMessage,
} from "@/lib/assessment-chat";

export function ChatPanel({ assessment, initialMessage = "", draft }: {
  assessment: AssessmentChatContext;
  initialMessage?: string;
  draft?: AssessmentChatDraft;
}) {
  const [messages, setMessages] = useState<AssessmentChatMessage[]>([]);
  const [input, setInput] = useState(draft?.text ?? initialMessage);
  const [appliedDraft, setAppliedDraft] = useState(draft);
  const [isLoading, setIsLoading] = useState(false);
  const [sendError, setSendError] = useState("");
  const conversationVersion = useRef(0);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  if (draft !== appliedDraft) {
    setAppliedDraft(draft);
    if (draft) setInput(draft.text);
  }

  useEffect(() => () => { conversationVersion.current += 1; }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  async function handleSend() {
    const text = input.trim();
    if (!text || isLoading) return;
    const version = conversationVersion.current;
    const message = { role: "user" as const, content: text };

    setInput("");
    setSendError("");
    setMessages((prev) => [...prev, message]);
    setIsLoading(true);

    try {
      const token = await requireAccessToken(undefined, assessment.userId);
      const turns = [...messages, message].slice(-ASSESSMENT_CHAT_MAX_MESSAGES).map(({ role, content }) => ({
        role,
        content: role === "assistant" ? content.slice(0, ASSESSMENT_CHAT_ANSWER_LIMIT) : content,
      }));
      const response = await sendAssessmentMessage({ ...assessment, claimId: draft?.claimId }, turns, token);
      if (version !== conversationVersion.current) return;
      setMessages((prev) => [...prev, { role: "assistant", content: response }]);
    } catch (error) {
      if (version !== conversationVersion.current) return;
      setInput(current => current || text);
      setMessages((prev) => prev.slice(0, -1));
      setSendError(error instanceof Error ? error.message : "Unable to send your message. Please try again.");
    } finally {
      if (version === conversationVersion.current) setIsLoading(false);
    }
  }

  function handleNewChat() {
    conversationVersion.current += 1;
    setMessages([]);
    setInput(draft?.text ?? initialMessage);
    setSendError("");
    setIsLoading(false);
  }

  const mdClasses =
    "text-sm [&_table]:w-full [&_table]:border-collapse [&_table]:my-2 [&_th]:border [&_th]:border-border [&_th]:bg-slate-200/50 [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-semibold [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1 dark:[&_th]:bg-card [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_ol]:my-1 [&_li]:my-0.5 [&_p]:my-1 [&_pre]:bg-slate-800 [&_pre]:text-slate-200 [&_pre]:rounded [&_pre]:p-2 [&_pre]:my-2 [&_pre]:overflow-x-auto [&_code]:text-primary [&_h1]:text-lg [&_h1]:font-bold [&_h1]:my-2 [&_h2]:text-base [&_h2]:font-bold [&_h2]:my-2 [&_h3]:font-bold [&_h3]:my-1";

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-card sm:flex-row dark:bg-background">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          {messages.length > 0 ? <Button type="button" variant="outline" size="sm"
            onClick={handleNewChat} disabled={isLoading}>New chat</Button> : null}

          {messages.length === 0 && (
            <div className="flex h-full items-center justify-center">
              <div className="text-center">
                <p className="text-lg font-medium text-muted-foreground">Ask about this assessment</p>
                {(draft?.text || initialMessage) && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => setInput(draft?.text ?? initialMessage)}
                    className="mt-4 h-auto max-w-full whitespace-normal rounded-full border border-border px-3 py-1.5 text-xs text-muted-foreground transition hover:border-border hover:text-primary dark:hover:border-primary/40">
                    Use suggested prompt
                  </Button>
                )}
              </div>
            </div>
          )}

          {messages.map(({ role, content }, index) => (
            <div key={index} className={`flex ${role === "user" ? "justify-end" : "justify-start"}`}>
              <div className={`max-w-[85%] px-4 py-3 ${role === "user"
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-foreground dark:bg-card"}`}>
                {role === "user" ? (
                  <div className="whitespace-pre-wrap text-sm">{content}</div>
                ) : (
                  <div className={mdClasses}>
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
                  </div>
                )}
              </div>
            </div>
          ))}

          {isLoading && (
            <div className="flex justify-start">
              <div className="bg-muted px-4 py-3 dark:bg-card">
                <div className="flex items-center gap-1.5">
                  <div className="h-2 w-2 animate-bounce rounded-full bg-slate-400" />
                  <div className="h-2 w-2 animate-bounce rounded-full bg-slate-400" style={{ animationDelay: "0.1s" }} />
                  <div className="h-2 w-2 animate-bounce rounded-full bg-slate-400" style={{ animationDelay: "0.2s" }} />
                </div>
              </div>
            </div>
          )}

          <div ref={messagesEndRef} />
        </div>

        <div className="border-t border-border p-4">
          {sendError ? <p role="alert" className="mb-2 text-sm text-destructive">{sendError}</p> : null}
          <div className="flex items-end gap-2">
            <Textarea
              rows={3}
              aria-label="Chat message"
              maxLength={ASSESSMENT_CHAT_QUESTION_LIMIT}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              placeholder="Ask about this assessment step…"
              disabled={isLoading}
              className="min-w-0 flex-1 resize-y rounded-lg border border-border bg-card px-4 py-2.5 text-sm text-foreground transition focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/30 disabled:opacity-60"
            />
            <Button
              variant="ghost"
              size="sm"
              type="button"
              aria-label="Send message"
              onClick={handleSend}
              disabled={isLoading || !input.trim()}
              className="h-auto whitespace-normal shrink-0 rounded-lg bg-primary p-2.5 text-primary-foreground transition hover:bg-primary/90 disabled:opacity-50"
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 12 3.269 3.125A59.769 59.769 0 0 1 21.485 12 59.768 59.768 0 0 1 3.27 20.875L5.999 12Zm0 0h7.5" />
              </svg>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
