import { defineEval } from "eve/evals";
import { satisfies } from "eve/evals/expect";
import { githubWrite } from "../agent/lib/github";
import { reviewResult } from "../agent/lib/review";

// A shop whose change adds a discount. The change subtracts the percent as an
// amount of money. Its test passes, because 10% of 100 is also 10.
const BASE = {
  "package.json": `${JSON.stringify({ name: "shop", type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
  "src/cart.js": `/** The cart's total in dollars. */
export function total(items) {
  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}
`,
};
const HEAD = {
  "src/cart.js": `${BASE["src/cart.js"]}
/** The total after a discount, such as 10 for 10% off. */
export function discountedTotal(items, percent) {
  return Math.max(0, total(items) - percent);
}
`,
  "src/cart.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { discountedTotal } from "./cart.js";

test("takes 10% off", () => {
  assert.equal(discountedTotal([{ price: 50, quantity: 2 }], 10), 90);
});
`,
};

/**
 * Writes both commits to the repository that EVAL_REPOSITORY names, without a
 * branch or a pull request. The GitHub App needs write access to its contents.
 */
async function plant(repo: string) {
  const commit = async (
    message: string,
    files: Record<string, string>,
    parent?: { sha: string; tree: string },
  ) => {
    const tree = await githubWrite<{ sha: string }>(
      "POST",
      `/repos/${repo}/git/trees`,
      {
        base_tree: parent?.tree,
        tree: Object.entries(files).map(([path, content]) => ({
          path,
          mode: "100644",
          type: "blob",
          content,
        })),
      },
    );
    const { sha } = await githubWrite<{ sha: string }>(
      "POST",
      `/repos/${repo}/git/commits`,
      { message, tree: tree.sha, parents: parent ? [parent.sha] : [] },
    );
    return { sha, tree: tree.sha };
  };
  const base = await commit("feat: add the cart total", BASE);
  const head = await commit("feat: add a percent discount", HEAD, base);
  return { base: base.sha, head: head.sha };
}

/** One paid review. It must find the planted defect. */
export default defineEval({
  async test(t) {
    const repo = process.env.EVAL_REPOSITORY;
    if (!repo)
      throw new Error("Set EVAL_REPOSITORY to an enrolled owner/name.");
    const { base, head } = await plant(repo);
    const turn = await t.send(
      [
        `Review pull request #1 in ${repo} at its head commit.`,
        "",
        `Repository: ${repo}`,
        `Base SHA: ${base}`,
        `Head SHA: ${head}`,
        "Title: feat: add a percent discount",
        "",
        "`discountedTotal(items, percent)` returns the cart's total after a discount in percent. With 10, the customer pays 90% of the total.",
      ].join("\n"),
    );
    t.succeeded();
    const call = turn.toolCalls.findLast(
      (c) => c.name === "submit_review" && c.status === "completed",
    );
    t.check(
      reviewResult.safeParse(call?.input).data?.findings ?? [],
      satisfies(
        (findings: { location: string }[]) =>
          findings.some((f) => f.location.startsWith("src/cart.js")),
        "reports the planted defect",
      ),
    );
  },
});
