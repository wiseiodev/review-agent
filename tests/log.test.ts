import { describe, expect, it } from "vitest";
import { trigger } from "../agent/lib/log";

const header =
  "Pull request synchronize: #3 feat(review): store review records and findings in neon";

// Message shapes from review-agent PR #3's session on 2026-11-03.
describe("trigger", () => {
  it("names the pull request action", () => {
    expect(
      trigger(
        "channel:github",
        "Pull request opened: #3 feat(review): store records",
      ),
    ).toBe("pull_request.opened");
    expect(trigger("channel:github", header)).toBe("pull_request.synchronize");
    // The run_checks policy also reviews a draft marked ready and a label.
    expect(
      trigger("channel:github", "Pull request ready_for_review: #9 fix(x): y"),
    ).toBe("pull_request.ready_for_review");
    expect(
      trigger("channel:github", "Pull request labeled: #9 fix(x): y"),
    ).toBe("pull_request.labeled");
  });

  it("calls any other GitHub message a comment", () => {
    expect(
      trigger("channel:github", "Answers to the review of `23c3832`:\n\n1. x"),
    ).toBe("comment");
    // The Approve reply arrived after the PR event line.
    expect(trigger("channel:github", `${header}\n\nApprove`)).toBe("comment");
    // A comment written like an event line never puts its text in the log.
    expect(trigger("channel:github", "Pull request sk_live_x: #4 please")).toBe(
      "comment",
    );
  });

  it("uses the channel kind outside GitHub", () => {
    expect(trigger("http", "Review acme/shop PR 1070")).toBe("http");
    expect(trigger(undefined, "x")).toBe("unknown");
  });
});
