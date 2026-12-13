import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import {
  deletedLines,
  escapeArea,
  lineRanges,
  mapRange,
} from "../agent/lib/escapes";
import {
  formatLessons,
  formatPastFindings,
  type Lesson,
} from "../agent/lib/memory";

describe("deletedLines", () => {
  // The shape of shop#1189's patch: an insert-only hunk, then a hunk
  // that replaces lines. Only the replaced lines count.
  const patch = [
    "@@ -10,6 +10,7 @@ const SUBSCRIPTION = 'acme_db'",
    " a",
    " b",
    " c",
    "+const VERIFY_ATTEMPTS = 3",
    " d",
    "@@ -297,5 +298,6 @@ async function refresh(aurora) {",
    " keep",
    "-old one",
    "-old two",
    "+new one",
    "+new two",
    "+new three",
    " keep",
    "\\ No newline at end of file",
  ].join("\n");

  it("returns the old-side lines that the fix deleted or replaced", () => {
    expect(deletedLines(patch)).toEqual([298, 299]);
  });

  it("groups lines into ranges and names the folder's area", () => {
    expect(lineRanges([300, 301, 299, 306])).toEqual([
      { start: 299, end: 301 },
      { start: 306, end: 306 },
    ]);
    expect(escapeArea("scripts/db/aurora-sync.mjs")).toEqual({
      area: "scripts/db",
      globs: ["scripts/db/**"],
    });
    expect(escapeArea("sst.config.ts")).toEqual({
      area: "sst.config.ts",
      globs: ["sst.config.ts"],
    });
  });
});

describe("mapRange", () => {
  // Main gained two lines above the fixed range after the reviewed head.
  const head = ["a", "b", "verify(once)", "fail()", "c"];
  const parent = ["a", "x", "y", "b", "verify(once)", "fail()", "c"];

  it("renumbers a range at the fix's merge parent at the reviewed head", () => {
    expect(mapRange(parent, head, { start: 5, end: 6 })).toEqual({
      start: 3,
      end: 4,
    });
  });

  it("picks the nearest copy and drops lines the head does not have", () => {
    const braces = ["}", "a", "}", "b", "}"];
    expect(
      mapRange(["x", "x", "x", "}"], braces, { start: 4, end: 4 }),
    ).toEqual({ start: 3, end: 3 });
    expect(mapRange(parent, head, { start: 2, end: 3 })).toBeNull();
  });
});

describe("formatLessons", () => {
  const lesson = (over: Partial<Lesson>): Lesson => ({
    area: "Platform operations",
    areaGlobs: ["scripts/**"],
    position: 1,
    kind: "checklist",
    trigger: null,
    consequence: null,
    guard: "Check the readbacks.",
    source: "manual",
    sourceRef: "docs/platform-operations.md",
    ...over,
  });

  it("puts the most specific area first and escapes before manual lessons", () => {
    const text = formatLessons(
      [
        lesson({ position: 1 }),
        lesson({
          area: "scripts/db",
          areaGlobs: ["scripts/db/**"],
          kind: "failure_mode",
          trigger: "A count runs while rows replicate.",
          consequence: "verify fails on a healthy slot.",
          guard: "Recheck differing tables.",
          source: "escape",
          sourceRef: "https://github.com/acme/shop/pull/1189",
        }),
        lesson({ area: "Web", areaGlobs: ["apps/web/**"] }),
      ],
      ["scripts/db/aurora-sync.mjs"],
    );
    expect(text).not.toBeNull();
    expect(text?.indexOf("### scripts/db")).toBeLessThan(
      text?.indexOf("### Platform operations") ?? 0,
    );
    expect(text).toContain(
      "- Failure mode: Trigger: A count runs while rows replicate.",
    );
    expect(text).not.toContain("### Web");
  });

  it("stays under the cap and counts what it leaves out", () => {
    const rows = Array.from({ length: 40 }, (_, i) =>
      lesson({ position: i + 1, guard: `Item ${i} ${"x".repeat(80)}` }),
    );
    const text = formatLessons(rows, ["scripts/run-checks.mjs"], 1_000) ?? "";
    expect(text).toMatch(/- \(\d+ more items not shown\)/);
    const items = text.split("\n").filter((l) => l.startsWith("- Checklist"));
    expect(items.join("\n").length).toBeLessThanOrEqual(1_000);
  });

  it("returns null when no area matches", () => {
    expect(formatLessons([lesson({})], ["apps/web/x.ts"])).toBeNull();
  });
});

describe("formatPastFindings", () => {
  it("names each finding's outcome and each escape", () => {
    const base = {
      pr: 1180,
      headSha: "abcdef1234",
      severity: "high",
      file: "scripts/db/branch.mjs",
      line: 12,
      claim: "Claim.",
      failure: "Failure.",
      resolvedSha: null,
      dismissedAt: null,
      dismissedBy: null,
      dismissedReason: null,
    };
    const text = formatPastFindings(
      "acme/shop",
      [
        {
          ...base,
          status: "superseded",
          dismissedAt: new Date("2026-11-02T00:00:00Z"),
          dismissedBy: "casey",
          dismissedReason: "By design.",
        },
        { ...base, status: "fixed", resolvedSha: "1234567890" },
        { ...base, status: "escaped" },
      ],
      [
        {
          fixPr: 1189,
          reviewedPr: 1187,
          files: ["scripts/db/aurora-sync.mjs"],
          failureClass: "count compared during live writes",
          guard: "Recheck differing tables.",
        },
      ],
    );
    expect(text).toContain("[dismissed by casey: By design.] shop#1180");
    expect(text).toContain("[fixed at 1234567]");
    expect(text).toContain("[escaped:");
    expect(text).toContain(
      "shop#1187 added lines in `scripts/db/aurora-sync.mjs` that fix shop#1189 changed",
    );
    expect(formatPastFindings("acme/shop", [], [])).toBeNull();
  });
});

describe("pastEscapes", () => {
  const queryOf = async (pr: number | null) => {
    const calls: { join?: unknown; where?: unknown } = {};
    const chain: Record<string, unknown> = {};
    for (const name of ["select", "from", "orderBy"]) chain[name] = () => chain;
    chain.leftJoin = (_table: unknown, on: unknown) => {
      calls.join = on;
      return chain;
    };
    chain.where = (condition: unknown) => {
      calls.where = condition;
      return chain;
    };
    chain.limit = async () => [];
    vi.resetModules();
    vi.doMock("../agent/lib/db/client", () => ({ getDb: () => chain }));
    try {
      const { pastEscapes } = await import("../agent/lib/memory");
      await pastEscapes("acme/shop", pr, ["a.ts"]);
    } finally {
      vi.doUnmock("../agent/lib/db/client");
    }
    const dialect = new PgDialect();
    const render = (x: unknown) =>
      dialect.sqlToQuery(x as Parameters<PgDialect["sqlToQuery"]>[0]);
    return { join: render(calls.join), where: render(calls.where) };
  };

  it("leaves out the escapes of the target's own PR", async () => {
    const { where } = await queryOf(1429);
    expect(where.sql).toContain('"escapes"."reviewed_pr" <> $');
    expect(where.params).toContain(1429);
  });

  it("keeps every escape for a target without a PR", async () => {
    const { where } = await queryOf(null);
    expect(where.sql).not.toContain("reviewed_pr");
  });

  it("joins only a lesson that is not retired", async () => {
    const { join } = await queryOf(1429);
    expect(join.sql).toMatch(
      /"escapes"\."lesson_id" = "lessons"\."id" and "lessons"\."retired_at" is null/,
    );
  });
});

describe("formatPastFindings guard", () => {
  const row = {
    fixPr: 1189,
    reviewedPr: 1187,
    files: ["a.ts"],
    failureClass: "class",
  };
  it("shows the guard only for an active lesson", () => {
    const text = (guard: string | null) =>
      formatPastFindings("acme/shop", [], [{ ...row, guard }]);
    expect(text("Recheck.")).toContain("Guard: Recheck.");
    expect(text(null)).toContain("fix shop#1189 changed (class).");
    expect(text(null)).not.toContain("Guard:");
  });
});
