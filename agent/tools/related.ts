import { defineTool } from "eve/tools";
import { z } from "zod";
import { logLine } from "../lib/log";
import { inWorkspace, NAME_PATTERN, relatedTo } from "../lib/related";
import { environment } from "../sandbox";

// One hop of name search at the checkout's head. checkout_pr and
// checkout_snapshot store the change's base in the checkout's git config, so
// the model passes a name only. The result is advice: nothing reads it for a
// finding or for the gate.
export default defineTool({
  description:
    "Search the checked-out head for a name: an identifier, or any other string such as a route path. Returns the lines that define it, the files that hold it as a whole word (files that the change touches first), and the test files that hold it. Call it for a name in calledNames or changedSymbols, or for a name that you read in the change. One hop only: call it again for a name in a result.",
  inputSchema: z.object({
    name: z
      .string()
      .min(3)
      .max(200)
      .regex(NAME_PATTERN)
      .describe("The name or string to search for, on one line."),
  }),
  label: { start: ({ name }) => `Find the other users of ${name}` },
  async execute({ name }, ctx) {
    try {
      const sandbox = await ctx.getSandbox(environment);
      const run = inWorkspace(sandbox);
      const [head, base] = await Promise.all([
        run("git rev-parse HEAD"),
        run("git config review.base"),
      ]);
      const headSha = head.stdout.trim();
      const baseSha = base.stdout.trim();
      if (!/^[0-9a-f]{40}$/.test(headSha) || !/^[0-9a-f]{40}$/.test(baseSha))
        throw new Error("No change is checked out.");
      const result = await relatedTo(run, name, baseSha, headSha);
      logLine("info", "related.called", {
        sessionId: ctx.session.id,
        definitions: result.definitions.length,
        users: result.users.length,
        tests: result.tests.length,
        more: result.more,
      });
      return result;
    } catch (error) {
      logLine("warn", "related.called", {
        sessionId: ctx.session.id,
        failed: true,
        definitions: null,
        users: null,
        tests: null,
        more: null,
      });
      return {
        error: `The search failed: ${error instanceof Error ? error.message : "unknown error"}. Read the files with grep instead.`,
      };
    }
  },
});
