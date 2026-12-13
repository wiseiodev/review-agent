import type { ChannelFrom } from "eve/channels";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reconcileCliReview } from "../agent/channels/cli";
import { claimCliTurn } from "../agent/hooks/cli-records";

const state = vi.hoisted(() => ({ values: {} as Record<string, unknown> }));
vi.mock("eve/context", async (original) => ({
  ...(await original<typeof import("eve/context")>()),
  defineState: (name: string, initial: () => unknown) => ({
    get: () => state.values[name] ?? initial(),
    update: (fn: (current: unknown) => unknown) => {
      state.values[name] = fn(state.values[name] ?? initial());
    },
  }),
}));
beforeEach(() => {
  state.values = {};
});

const row = {
  id: "c597de6c-949b-4367-841a-e98db01fcfef",
  repo: "acme/review-agent",
  actor: "writer",
  status: "queued",
};

describe("CLI request recovery", () => {
  it("retries uncertain delivery at the same authenticated address and accepts it once", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("before acceptance"))
      .mockResolvedValue({});
    const from = vi.fn(() => ({ send })) as unknown as ChannelFrom;
    await expect(reconcileCliReview(row, from)).rejects.toThrow(
      "before acceptance",
    );
    await reconcileCliReview(row, from);
    await reconcileCliReview(row, from);
    expect(send).toHaveBeenCalledTimes(3);
    for (const [, options] of send.mock.calls)
      expect(options).toEqual({
        auth: {
          authenticator: "air-cli",
          principalId: "writer",
          principalType: "user",
          attributes: { cliReviewId: row.id, repository: row.repo },
        },
      });
    expect(claimCliTurn("turn-1")).toBe(true);
    expect(claimCliTurn("turn-1")).toBe(true);
    expect(claimCliTurn("turn-2")).toBe(false);
    expect(claimCliTurn("turn-3")).toBe(false);
    expect(from).toHaveBeenCalledWith(row.id);
  });

  it("retries cancellation after a failed call while leaving terminal requests alone", async () => {
    const cancel = vi
      .fn()
      .mockRejectedValueOnce(new Error("lost cancellation"))
      .mockResolvedValue({});
    const send = vi.fn();
    const from = vi.fn(() => ({ cancel, send })) as unknown as ChannelFrom;
    const cancelling = { ...row, status: "cancelling" };
    await expect(reconcileCliReview(cancelling, from)).rejects.toThrow(
      "lost cancellation",
    );
    await reconcileCliReview(cancelling, from);
    for (const status of ["completed", "running", "failed", "cancelled"])
      await reconcileCliReview({ ...row, status }, from);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
  });
});
