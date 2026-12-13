import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, expect, it, vi } from "vitest";
import type { CliConfiguration } from "../agent/lib/cli-configuration";
import {
  cleanCliReviews,
  cliReviewsOf,
  currentConfiguration,
} from "../agent/lib/cli-reviews";

// The CLI review that can conclude a PR's head in place of a PR review. The
// rows are the completed reviews of the head's tree and merge base, newest
// first.
const configuration = {
  gptRoute: "terra",
  profile: { nodeVersion: "24.22.1", testCommand: null },
  rules: [],
} as unknown as CliConfiguration;
const review = (id: string, values: Record<string, unknown> = {}) => ({
  id,
  actor: "writer",
  mode: "committed",
  status: "completed",
  result: { score: 5, findings: [] },
  configuration,
  generatedFiles: [],
  baseGeneratedFiles: [],
  ...values,
});
const data = vi.hoisted(() => ({
  rows: [] as unknown[],
  current: null as unknown,
  where: null as unknown,
}));
vi.mock("../agent/lib/cli-configuration", async (original) => ({
  ...(await original<typeof import("../agent/lib/cli-configuration")>()),
  cliConfiguration: async () => data.current,
}));
vi.mock("../agent/lib/db/client", () => ({
  getDb: () => ({
    select: () => ({
      from: () => ({
        where: (condition: unknown) => {
          data.where = condition;
          return { orderBy: async () => data.rows };
        },
      }),
    }),
  }),
}));
beforeEach(() => {
  data.rows = [];
  data.current = configuration;
});
const clean = async (...rows: ReturnType<typeof review>[]) =>
  cleanCliReviews(rows as never, await currentConfiguration("acme/shop"));

it("reads the reviews of the repository that completed or still run, by their own tree and merge base", async () => {
  data.rows = [review("only")];
  const tree = "d".repeat(40);
  const base = "b".repeat(40);

  expect(
    await cliReviewsOf("acme/shop", {
      treeSha: tree,
      baseSha: base,
    }),
  ).toEqual(data.rows);
  // Each condition ties the review to the PR head's content. Without one, a
  // review of other files or another base could pass it. Only a failed or a
  // cancelled review is left out, so each status that can still give a result
  // is read, such as a review whose cancel is pending.
  const { sql, params } = new PgDialect().sqlToQuery(data.where as SQL);
  expect(sql).toBe(
    '("cli_reviews"."repo" = $1 and "cli_reviews"."tree_sha" = $2 and "cli_reviews"."base_sha" = $3 and "cli_reviews"."status" not in ($4, $5))',
  );
  expect(params).toEqual(["acme/shop", tree, base, "failed", "cancelled"]);
});

it("gives the clean reviews of the head's tree and base, newest first", async () => {
  expect(await clean()).toEqual([]);
  expect(await clean(review("newest"), review("older"))).toEqual([
    "newest",
    "older",
  ]);
});

it("keeps the PR review when one review of that tree and base has a finding, has no result, or still runs", async () => {
  const finding = { score: 3, findings: [{ severity: "high" }] };
  expect(
    await clean(review("clean"), review("older", { result: finding })),
  ).toEqual([]);
  expect(
    await clean(review("clean"), review("older", { result: null })),
  ).toEqual([]);
  // A review that still runs can report a finding. So can a review whose
  // cancel is pending, and it can already have saved one.
  for (const status of ["queued", "running", "cancelling"]) {
    expect(
      await clean(review("clean"), review("later", { status, result: null })),
    ).toEqual([]);
  }
  expect(
    await clean(
      review("clean"),
      review("later", { status: "cancelling", result: finding }),
    ),
  ).toEqual([]);
  // A staged review cannot conclude a check, but its finding still counts.
  expect(
    await clean(
      review("clean"),
      review("staged", { mode: "staged", result: finding }),
    ),
  ).toEqual([]);
});

it("takes only a person's review of the commit's files with a score of 5 that left out no generated file, also in an uploaded base", async () => {
  const others = [
    review("unsure", { result: { score: 4, findings: [] } }),
    review("partial", { generatedFiles: ["db/snapshot.json"] }),
    review("stacked", { baseGeneratedFiles: ["db/snapshot.json"] }),
    review("service", { actor: "vercel:prj_builder1234567890:production" }),
    review("staged", { mode: "staged" }),
  ];
  expect(await clean(...others)).toEqual([]);
  expect(
    await clean(...others, review("working", { mode: "working" })),
  ).toEqual(["working"]);
  // A review from before the column has no record of its base.
  expect(await clean(review("older", { baseGeneratedFiles: null }))).toEqual([
    "older",
  ]);
});

it("takes only a review under the repository's current configuration", async () => {
  const rows = [review("pinned"), review("unpinned", { configuration: null })];
  expect(await clean(...rows)).toEqual(["pinned"]);
  // A changed route or profile since the review, as `air review status` reads
  // it.
  data.current = { ...configuration, gptRoute: "sol" };
  expect(await clean(...rows)).toEqual([]);
  // A null value reads as a missing key, as for a profile from before a column.
  data.current = {
    ...configuration,
    profile: { ...configuration.profile, rustToolchain: null },
  };
  expect(await clean(...rows)).toEqual(["pinned"]);
});
