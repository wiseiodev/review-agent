import type { CompactionContext } from "eve/experimental/compaction";
import { expect, it, vi } from "vitest";
import { freshContext } from "../agent/lib/fresh-context";

const context = () => {
  const call = vi.fn();
  const ctx = {
    requested: true,
    history: [
      { role: "user", kind: "user", content: "Review pull request #7." },
      { role: "assistant", content: "Found one defect." },
    ],
    call,
  } as unknown as CompactionContext;
  return { ctx, call };
};
const below = vi.fn();

it("drops the earlier turns that the channel asks to drop, without a model call", async () => {
  const { ctx, call } = context();

  const history = await freshContext(ctx, below);

  expect(history).toHaveLength(1);
  expect(JSON.stringify(history)).not.toContain("one defect");
  expect(call).not.toHaveBeenCalled();
  // A second request in a row keeps what the first one left.
  expect(await freshContext({ ...ctx, history: history ?? [] }, below)).toEqual(
    history,
  );
});
