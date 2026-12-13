import { defineState } from "eve/context";
import { LINEAR_CONNECTOR } from "./config";

// A body names many related issues, so only a line that starts with one of
// Linear's magic words names the change's issue.
const linearLine =
  /^[ \t]*(?:close[sd]?|closing|fix(?:es|ed|ing)?|resolve[sd]?|resolving|complete[sd]?|completing|implement(?:s|ed|ing)?|refs?|references|part of|relate[sd] to|contributes to|towards?|updates|linear issue)\b.*$/gim;
// Any team's key counts. A wrong match, such as GPT-6, costs one failed lookup.
const issueKey = /(?<![a-z0-9])[a-z][a-z0-9]*-[1-9][0-9]*(?![a-z0-9])/gi;

/**
 * The Linear issue keys that a change names: each key in `texts`, such as a
 * title, a branch, or CLI instructions, and each on a Linear line of `body`.
 * Null when the deployment has no Linear connector, so a review cannot read an
 * issue.
 */
export function linearIssueKeys(
  texts: string[],
  body = "",
  connector = LINEAR_CONNECTOR,
): string[] | null {
  if (!connector) return null;
  const text = [...texts, ...(body.match(linearLine) ?? [])].join("\n");
  return [
    ...new Set((text.match(issueKey) ?? []).map((key) => key.toUpperCase())),
  ];
}

const fresh = (turnId: string) => ({
  turnId,
  keys: [] as string[],
  tried: false,
  refused: false,
});
const state = defineState("review-agent.linear", () => fresh(""));

/** The turn's issue keys, and whether the turn has made a Linear call. */
export function linearTurn(turnId: string) {
  const current = state.get();
  return current.turnId === turnId ? current : fresh(turnId);
}

export function noteLinear(
  turnId: string,
  change: Partial<Omit<ReturnType<typeof fresh>, "turnId">>,
) {
  state.update((current) => ({
    ...(current.turnId === turnId ? current : fresh(turnId)),
    ...change,
  }));
}
