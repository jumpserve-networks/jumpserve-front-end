"use client";

import { useState } from "react";
import { Button } from "@/app/components/ui/button";

export function AssessmentPrompt({ value }: { value: string }) {
  const [message, setMessage] = useState("");

  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(value);
      setMessage("Copied.");
    } catch {
      setMessage("Copy failed. Select the text and copy it manually.");
    }
  }

  return (
    <div className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p>Claude Code or Codex prompt</p>
        <div className="flex items-center gap-2">
          <span role="status" className="text-xs text-muted-foreground">{message}</span>
          <Button type="button" size="sm" variant="outline" aria-label="Copy assessment prompt" onClick={copyPrompt}>
            Copy
          </Button>
        </div>
      </div>
      <pre tabIndex={0} aria-label="assessment prompt" className="whitespace-pre-wrap break-words rounded-md bg-muted p-3 font-sans text-sm">
        {value}
      </pre>
    </div>
  );
}
