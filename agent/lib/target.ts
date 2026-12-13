import type { ModelMessage } from "ai";

/** A user message's text, or an empty string for any other message. */
export function userText(message: ModelMessage): string {
  if (message.role !== "user") return "";
  return typeof message.content === "string"
    ? message.content
    : message.content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("");
}

/**
 * The messages through the last user message. A step's input can end with
 * tool results, and reviewTarget reads only the trailing user messages.
 */
export function throughLastUser(
  messages: readonly ModelMessage[],
): readonly ModelMessage[] {
  let end = messages.length;
  while (end > 0 && messages[end - 1].role !== "user") end--;
  return messages.slice(0, end);
}

export interface Target {
  repo: string;
  base: string;
  head: string;
  // The GitHub block's pull_request_number, or "pull request #N" in an API
  // request. agent/lib/memory.ts leaves out the PR's own findings.
  pr: number | null;
}

/**
 * The last context message of each GitHub delivery, which agent/channels/
 * github.ts adds to each turn that it dispatches. Eve puts a hook's context
 * after its own PR context and before the comment, so the message after
 * <github_context> is always a context message, never the comment.
 */
export const GITHUB_CONTEXT_END =
  "End of the GitHub channel's context. The next message, when there is one, is the comment or the pull request event that started this turn.";

/**
 * The repository and SHAs that the turn's input names. That input is the
 * user messages after the last reply: an API request such as an eval, or the
 * GitHub channel's context blocks and then the comment. A message that steers
 * the turn before its first reply adds a second delivery, so the newest
 * delivery wins. A GitHub delivery is its <github_context> message, its
 * <github_pull_request> message, GITHUB_CONTEXT_END, and then its comment or
 * event line. Eve leaves out the <github_pull_request> message when it cannot
 * read the PR, and a comment that only names the agent when Eve removes the
 * name. Only the two context blocks name a GitHub turn's target, so a comment
 * never supplies one. An API request names its own target, and Eve can fold
 * two requests into one message, so there the last line wins. The channel is
 * Eve's channel kind, which is "channel:github" for a GitHub turn.
 */
export function reviewTarget(
  messages: readonly ModelMessage[],
  channel?: string,
): Target | null {
  if (channel === "channel:github") {
    const delivery = newestDelivery(messages);
    // The first line wins, so the PR body cannot replace the block's lines.
    return delivery &&
      /^<github_pull_request>$/m.test(delivery[1]) &&
      delivery[2] === GITHUB_CONTEXT_END
      ? targetIn(`${delivery[0]}\n${delivery[1]}`)
      : null;
  }
  const input: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== "user") break;
    const text = userText(messages[i]);
    input.unshift(text);
    if (targetIn(text) !== null) break;
  }
  return targetIn(input.join("\n"), true);
}

/**
 * Whether the turn's newest GitHub delivery is a push to its PR: its
 * event line is Eve's `synchronize` line. Eve adds `is_mentioned` to the
 * <github_context> block of each comment, so a comment that copies the line
 * is never a push. A label and the admin's request have their own actions.
 */
export function pushDelivery(messages: readonly ModelMessage[]): boolean {
  const delivery = newestDelivery(messages);
  return (
    delivery !== null &&
    delivery[2] === GITHUB_CONTEXT_END &&
    !/^is_mentioned: /m.test(delivery[0]) &&
    /^Pull request synchronize: #\d+(?: |$)/.test(delivery[3] ?? "")
  );
}

// The user messages of the newest GitHub delivery, from its <github_context>
// message, or null. A comment is one message, so a comment that starts with
// the block is not a delivery.
function newestDelivery(messages: readonly ModelMessage[]): string[] | null {
  const input: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== "user") break;
    const text = userText(messages[i]);
    input.unshift(text);
    if (text.startsWith("<github_context>") && input.length > 1) return input;
  }
  return null;
}

function targetIn(text: string, last = false): Target | null {
  const find = (pattern: RegExp, within = text) => {
    const matches = [...within.matchAll(pattern)];
    return last ? matches.at(-1) : matches[0];
  };
  const repo = find(/^repository: ([\w.-]+\/[\w.-]+)$/gim)?.[1];
  const base = find(/^base[ _]sha: ([0-9a-f]{40})$/gim)?.[1];
  const head = find(/^head[ _]sha: ([0-9a-f]{40})$/gim);
  // An API request names its PR before its SHAs, and the issue text after
  // them can cite another PR, so only a number before the head line counts.
  const pr =
    find(/^pull_request_number: (\d+)$/gim)?.[1] ??
    find(/pull request #(\d+)/gi, text.slice(0, head?.index))?.[1];
  return repo && base && head
    ? { repo, base, head: head[1], pr: pr ? Number(pr) : null }
    : null;
}
