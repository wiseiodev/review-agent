import { createHash } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { GitHubReadError, githubRead } from "./github";
import type { ReviewResult } from "./review";

// A PR's finding history: which findings repeat one defect across heads, in
// what order the heads came, which reference each defect shows, and the
// GitHub reads of files and commits that decide them.

/**
 * Identifies a finding across heads by the code on its line: the code moves
 * with the line, and a fix changes it. Without that code, the claim stands in.
 */
export function fingerprint(
  file: string,
  code: string | undefined,
  claim: string,
): string {
  const key = (code?.trim() ? code : claim).replace(/\s+/g, " ").trim();
  return createHash("sha256").update(`${file}\n${key}`).digest("hex");
}

/**
 * Hashes each of the two lines on each side of a finding's line. Identical
 * lines in one file usually differ here. An insertion elsewhere keeps all four,
 * and a change beside the line keeps most of them.
 */
export function neighborhood(
  lines: readonly string[] | undefined,
  line: number | null,
): string | null {
  if (!lines || line === null) return null;
  return [-2, -1, 1, 2]
    .map((d) =>
      createHash("sha256")
        .update(lines[line - 1 + d]?.trim() ?? "")
        .digest("hex")
        .slice(0, 16),
    )
    .join(" ");
}

// How closely two neighborhoods match: an exact match first, then the number of
// neighbor lines they share in any position.
function closeness(a: string | null, b: string | null): number {
  if (!a || !b) return 0;
  if (a === b) return Number.POSITIVE_INFINITY;
  const near = new Set(a.split(" "));
  return new Set(b.split(" ").filter((hash) => near.has(hash))).size;
}

/**
 * Orders reviews that arrive sorted by head commit time and then start time.
 * A commit time can equal its parent's (a rebase) or fall behind it (clock
 * skew), so each review moves before the first earlier review whose head
 * descends from its head. Unrelated heads keep their commit time order, and
 * reviews of one head keep their start order.
 */
export async function inHeadOrder<T extends { headSha: string }>(
  reviews: readonly T[],
  isAncestor: (older: string, newer: string) => Promise<boolean>,
): Promise<T[]> {
  const ordered: T[] = [];
  for (const review of reviews) {
    let at = ordered.length;
    for (let i = ordered.length - 1; i >= 0; i--) {
      if (
        ordered[i].headSha !== review.headSha &&
        (await isAncestor(review.headSha, ordered[i].headSha))
      ) {
        at = i;
      }
    }
    ordered.splice(at, 0, review);
  }
  return ordered;
}

export interface StoredFinding {
  id: string;
  earlierFindingId?: string | null;
  fingerprint: string;
  context: string | null;
  file: string;
  position?: number | null;
  line?: number | null;
}

export interface FindingOutcome {
  firstFindingId: string;
  status: "open" | "fixed" | "superseded";
  resolvedSha: string | null;
}

/**
 * Rebuilds a PR's finding history from its reviews in head order, so the order
 * in which reviews finish never matters. In each review:
 * - A finding with an `earlierFindingId` repeats that finding. The repeat takes
 *   the first finding's id, and the earlier copy is superseded.
 * - A report that names its repeats (`namesRepeats`) states
 *   each identity, so its finding without an `earlierFindingId` is a new
 *   defect, even on an earlier finding's line. In an older report, a
 *   finding with the fingerprint of an open finding that an older report also
 *   saved repeats it, one to one, as its version joined it. So a replay never
 *   splits a saved join, and an older report never joins a finding that the
 *   ID rule saved, also after a reset reorders the heads. Among
 *   identical lines, an exact neighborhood wins, then the most shared neighbor
 *   lines, then the oldest.
 * - Only an explicit verification fixes an earlier finding. A repeat in the
 *   same report wins over a contradictory verification. Omission keeps it open.
 * - A verification fixes a defect only when each of its copies is from the
 *   verification's head, an earlier head in head order, or the head of a copy
 *   that it cites. A copy from a later head, such as a regression on a
 *   descendant, keeps the defect open, even after an older head's repeat
 *   took it over.
 * `reviews` is in head order. Each report's findings replay in report order,
 * whatever order the caller read them in, so every caller gets one history.
 */
export async function replayFindings(
  reviews: readonly {
    headSha: string;
    startedAt?: number;
    findings: readonly StoredFinding[];
    fixedFindings?: ReviewResult["fixedFindings"] | null;
    /** `reviews.names_repeats`: link this report's findings only by ID. */
    namesRepeats?: boolean;
  }[],
): Promise<Map<string, FindingOutcome>> {
  const outcomes = new Map<string, FindingOutcome>();
  const owner = new Map(
    reviews.flatMap((r, i) => r.findings.map((f) => [f.id, i] as const)),
  );
  const precedes = (id: string, i: number) => {
    const before = owner.get(id);
    return (
      before !== undefined &&
      before !== i &&
      (reviews[before].startedAt ?? before) < (reviews[i].startedAt ?? i)
    );
  };
  // Head order remains the default. A reset can verify a finding on a newer
  // commit, so explicit references to an already reported finding take
  // priority.
  const ordered: number[] = [];
  const visited = new Set<number>();
  const visit = (i: number) => {
    if (visited.has(i)) return;
    visited.add(i);
    const r = reviews[i];
    for (const id of [
      ...(r.fixedFindings ?? []).map((f) => f.findingId),
      ...r.findings.flatMap((f) =>
        f.earlierFindingId ? [f.earlierFindingId] : [],
      ),
    ]) {
      const prior = owner.get(id);
      if (prior !== undefined && precedes(id, i) && prior > i) {
        // Keep the cited report's earlier history with it. Legacy copies have
        // no explicit IDs, and need their fingerprint matches before a reset.
        for (let j = 0; j <= prior; j++) {
          if ((reviews[j].startedAt ?? j) < (r.startedAt ?? i)) visit(j);
        }
      }
    }
    ordered.push(i);
  };
  for (let i = 0; i < reviews.length; i++) visit(i);
  // `lineJoins`: an older report saved this finding, so it can join by line.
  let open: (StoredFinding & {
    headSha: string;
    firstFindingId: string;
    lineJoins: boolean;
  })[] = [];
  for (const i of ordered) {
    const { headSha, findings, fixedFindings, namesRepeats } = reviews[i];
    // Resolve only IDs already seen on this PR, before this report. Following
    // the copy's rebuilt chain keeps verifications intact after a late review.
    // A verification speaks for its own head and the heads of the copies that
    // it cites: for each defect, the latest of them in head order. A reset can
    // move this report after a later head's copy, which then keeps it open.
    const reach = new Map<string, number>();
    for (const { findingId, evidence } of fixedFindings ?? []) {
      const prior = outcomes.get(findingId);
      if (!prior || !precedes(findingId, i) || !evidence.trim()) continue;
      const at = Math.max(
        reach.get(prior.firstFindingId) ?? i,
        owner.get(findingId) ?? i,
      );
      reach.set(prior.firstFindingId, at);
    }
    const fixes = (defect: string) => {
      const at = reach.get(defect);
      return (
        at !== undefined &&
        [...outcomes].every(
          ([id, o]) =>
            o.firstFindingId !== defect || (owner.get(id) ?? i) <= at,
        )
      );
    };
    const remaining = [...open];
    // Explicit identity wins before an unrelated finding can consume the same
    // code fingerprint. This order is only for matching, never report display.
    const identified = (f: StoredFinding) =>
      Boolean(f.earlierFindingId && precedes(f.earlierFindingId, i));
    const last = Number.MAX_SAFE_INTEGER;
    const found = [...findings]
      .sort(
        (a, b) =>
          Number(identified(b)) - Number(identified(a)) ||
          (a.position ?? last) - (b.position ?? last) ||
          (a.line ?? last) - (b.line ?? last) ||
          a.id.localeCompare(b.id),
      )
      .map((finding) => {
        const earlier =
          finding.earlierFindingId && precedes(finding.earlierFindingId, i)
            ? outcomes.get(finding.earlierFindingId)?.firstFindingId
            : undefined;
        let match = remaining.find((f) => f.firstFindingId === earlier);
        for (const f of remaining) {
          if (
            !earlier &&
            !namesRepeats &&
            f.lineJoins &&
            f.fingerprint === finding.fingerprint &&
            (!match ||
              closeness(f.context, finding.context) >
                closeness(match.context, finding.context))
          ) {
            match = f;
          }
        }
        if (match) {
          remaining.splice(remaining.indexOf(match), 1);
          outcomes.set(match.id, {
            firstFindingId: match.firstFindingId,
            status: "superseded",
            resolvedSha: null,
          });
        }
        const firstFindingId = match?.firstFindingId ?? finding.id;
        outcomes.set(finding.id, {
          firstFindingId,
          status: "open",
          resolvedSha: null,
        });
        return {
          ...finding,
          headSha,
          firstFindingId,
          lineJoins: !namesRepeats,
        };
      });
    const stillOpen = [];
    for (const f of remaining) {
      if (fixes(f.firstFindingId)) {
        outcomes.set(f.id, {
          firstFindingId: f.firstFindingId,
          status: "fixed",
          resolvedSha: headSha,
        });
      } else {
        stillOpen.push(f);
      }
    }
    open = [...stillOpen, ...found];
  }
  return outcomes;
}

/**
 * The reference of each finding that has none. `reviews` holds the PR's
 * findings with their defect (first finding id), in head order. A new copy
 * takes the lowest reference that its defect's copies showed, so a repeat keeps
 * it at any position in its report, and a new defect takes the PR's next
 * number, in report order. A copy never changes the reference that its report
 * showed, so no number is reused. A defect that a history rebuild joined lists
 * the references of both parts. Both parts of a defect that a rebuild split
 * keep the reference that their reports showed, and a reply that cites it
 * answers each part that a report showed before the reply.
 */
export function findingRefs(
  reviews: readonly {
    findings: readonly {
      id: string;
      firstFindingId: string;
      position: number | null;
      ref: number | null;
    }[];
  }[],
  lastRef: number,
): Map<string, number> {
  const order = (p: number | null) => p ?? Number.MAX_SAFE_INTEGER;
  const defects = new Map<string, { id: string; ref: number | null }[]>();
  for (const { findings } of reviews) {
    for (const f of [...findings].sort(
      (a, b) => order(a.position) - order(b.position),
    )) {
      defects.set(f.firstFindingId, [
        ...(defects.get(f.firstFindingId) ?? []),
        f,
      ]);
    }
  }
  const refs = new Map<string, number>();
  let next = lastRef;
  for (const copies of defects.values()) {
    const shown = copies.flatMap((f) => (f.ref === null ? [] : [f.ref]));
    const ref = shown.length > 0 ? Math.min(...shown) : ++next;
    for (const f of copies) if (f.ref === null) refs.set(f.id, ref);
  }
  return refs;
}

/** A file's lines at a commit, or null when the commit does not have it. */
export async function readLines(
  repo: string,
  file: string,
  sha: string,
): Promise<string[] | null> {
  const path = file.split("/").map(encodeURIComponent).join("/");
  try {
    const response = await githubRead(
      `/repos/${repo}/contents/${path}?ref=${sha}`,
      "application/vnd.github.raw+json",
    );
    return (await response.text()).split("\n");
  } catch (error) {
    if (error instanceof GitHubReadError && error.status === 404) return null;
    throw error;
  }
}

// Each finding's file at the reviewed head, read from GitHub rather than the
// sandbox, where the review may have changed files.
export async function filesAt(
  repo: string,
  headSha: string,
  located: readonly { file: string; line: number | null }[],
): Promise<(string[] | undefined)[]> {
  const files = new Map<string, Promise<string[] | undefined>>();
  for (const { file, line } of located) {
    if (line === null || files.has(file)) continue;
    files.set(
      file,
      retried(() => readLines(repo, file, headSha)).then(
        (lines) => lines ?? undefined,
        (error) => {
          console.warn("Could not read a finding's file", { file, error });
          return undefined;
        },
      ),
    );
  }
  return Promise.all(
    located.map(({ file, line }) =>
      line === null ? undefined : files.get(file),
    ),
  );
}

// The GitHub reads that one PR's replay needs, cached per save.
export function prHistory(repo: string, retry = true) {
  const cache = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    let result = cache.get(key) as Promise<T> | undefined;
    if (!result) {
      result = retry ? retried(read) : read();
      cache.set(key, result);
    }
    return result;
  };
  // The 100 latest commits in a head's history, read once per head.
  const history = (sha: string) =>
    once(`history:${sha}`, async () => {
      const response = await githubRead(
        `/repos/${repo}/commits?sha=${sha}&per_page=100`,
      );
      const commits = (await response.json()) as { sha: string }[];
      return new Set(commits.map((c) => c.sha));
    });
  return {
    lines: (file: string, sha: string) =>
      once(`lines:${sha}:${file}`, () => readLines(repo, file, sha)),
    // Either head's history settles most pairs. Diverged heads, or heads more
    // than 100 commits apart, fall back to an exact compare.
    isAncestor: async (older: string, newer: string) => {
      if ((await history(newer)).has(older)) return true;
      if ((await history(older)).has(newer)) return false;
      return once(`compare:${older}...${newer}`, async () => {
        const response = await githubRead(
          `/repos/${repo}/compare/${older}...${newer}`,
        );
        const { status } = (await response.json()) as { status: string };
        return status === "ahead";
      });
    },
  };
}

// Eve does not retry a hook that throws, so each GitHub read retries here for
// about 12 s. One that still fails rejects, and saveResult keeps the stored
// outcomes.
async function retried<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt === 4) throw error;
      await setTimeout(2000 * attempt);
    }
  }
}
