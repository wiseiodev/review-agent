import { defineState } from "eve/context";

export const newCall = () => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  generationId: undefined as string | undefined,
  failed: false,
});

export type ModelCall = ReturnType<typeof newCall>;

export const newTurn = () => ({
  triggers: [] as string[],
  model: null as string | null,
  // The turn's model calls, by Eve's run ID.
  calls: {} as Record<string, ModelCall>,
  repository: null as string | null,
  pullRequest: null as number | null,
  headSha: null as string | null,
});

// The running turn for agent/hooks/turn-log.ts.
export const turnLog = defineState("review-agent.turn-log", () => ({
  turn: newTurn(),
}));

// The PR that a turn reviewed. checkout_pr's result gives it for API reviews,
// and the GitHub channel's state gives it for the channel's own turns.
export function recordTarget(target: {
  repository: string | null;
  pullRequest: number | null;
  headSha: string | null;
}): void {
  turnLog.update((s) => ({ ...s, turn: { ...s.turn, ...target } }));
}

// Writes one JSON line, so a Vercel log search for a session or a PR finds
// every line about it. Callers pass IDs, counts and outcomes only: never
// message text, PR code or credentials.
export function logLine(
  level: "info" | "warn" | "error",
  event: string,
  fields: Record<string, unknown>,
): void {
  console[level](JSON.stringify({ event, ...fields }));
}

// A failed GitHub call for a log line: its HTTP status and error name, never
// the response text.
export function errorFields(error: unknown) {
  return {
    status: (error as { status?: unknown })?.status ?? null,
    error: error instanceof Error ? error.name : "unknown",
  };
}

// What started a turn's message, without its text. The GitHub channel sends a
// PR event as one "Pull request <action>: #<n> <title>" line, and it dispatches
// only the actions that pullRequestTriggers in agent/lib/settings.ts names.
// Any other GitHub message is a comment, including a comment that the channel
// puts after that line. A hook gets only the message text, so a comment that
// copies that line exactly gets the event's label. The label is a log field
// only, and it never holds the comment's text.
export function trigger(channel: string | undefined, message: string): string {
  if (channel !== "channel:github") return channel ?? "unknown";
  const event =
    /^Pull request (opened|synchronize|ready_for_review|labeled): #\d+ [^\n]*$/.exec(
      message,
    );
  return event ? `pull_request.${event[1]}` : "comment";
}
