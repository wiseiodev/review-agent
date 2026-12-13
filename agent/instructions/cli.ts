import { defineDynamic, defineInstructions } from "eve/instructions";
import { cliReview, cliReviewId } from "../lib/cli-reviews";
import { snapshotMemory } from "../lib/memory";

// Eve asks before each model call, and the turn keeps its first answer.
export default defineDynamic(async (ctx) => {
  const id = cliReviewId(ctx);
  if (!id) return null;
  const content = await ctx.memo(
    ["cli-review", id, ctx.turn?.id ?? null],
    async () => {
      const row = await cliReview(id);
      if (!row?.payload)
        return "The local snapshot is unavailable. Do not submit a successful review.";
      const memory = await snapshotMemory(
        {
          repo: row.repo,
          base: row.baseSha,
          head: row.treeSha,
          pr: null,
          files: row.payload.files.map((file) => file.path),
        },
        ctx.session.id,
      );
      return `Local snapshot review. Use checkout_snapshot.\nReview intent:\n${row.instructions || "Review the selected changes for concrete defects."}\n\n${memory?.map((item) => item.content).join("\n\n") ?? "Review memory is unavailable."}`;
    },
  );
  return defineInstructions({ role: "user", content });
});
