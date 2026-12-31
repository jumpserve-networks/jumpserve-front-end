import "server-only";
import OpenAI from "openai";
import { hostedBreakdownRequest, parseHostedBreakdownResult, readHostedBreakdownText } from "./hosted-paper-breakdown";
import { paperIntakeCredentials } from "./paper-intake-credentials";
import { readHostedBreakdownLease } from "./jumpserve-mcp-store";

export async function prepareHostedPaperBreakdown(assessmentId: string, lease: string, input: unknown, signal: AbortSignal) {
  // Leave time for the signed coordinator bridge to return before its request deadline.
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(17_000)]);
  const paper = readHostedBreakdownText(input);
  if (!paper) return { status: "fallback" as const };
  const context = await readHostedBreakdownLease(assessmentId, lease);
  if (!context) return { status: "unavailable" as const };
  try {
    const credentials = await paperIntakeCredentials();
    if (!credentials || deadline.aborted) return { status: "fallback" as const };
    const client = new OpenAI({ apiKey: credentials.openaiApiKey, maxRetries: 0 });
    const request = hostedBreakdownRequest(paper, context.instructions, context.state);
    const result = await client.responses.create(request, { signal: deadline });
    if (result.status !== "completed" || deadline.aborted) return { status: "fallback" as const };
    const breakdown = parseHostedBreakdownResult(result.output_text, paper, context.state);
    return breakdown ? { status: "prepared" as const, breakdown } : { status: "fallback" as const };
  } catch {
    return { status: "fallback" as const };
  }
}
