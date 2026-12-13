import { beforeEach, describe, expect, it, vi } from "vitest";
import { cliAccess } from "../agent/lib/cli-auth";
import { cliReviewId } from "../agent/lib/cli-reviews";
import { installedRepo, repoPermission } from "../agent/lib/github";

vi.mock("../agent/lib/github", async (original) => ({
  ...(await original<typeof import("../agent/lib/github")>()),
  installedRepo: vi.fn(),
  repoPermission: vi.fn(),
}));
vi.mock("eve/local-dev", () => ({ getLocalDevCapability: () => undefined }));
beforeEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("CLI access", () => {
  it("does not treat a publicly readable repository as an installed repository", async () => {
    vi.mocked(installedRepo).mockResolvedValue(null);
    vi.mocked(repoPermission).mockResolvedValue("write");
    expect(await cliAccess("other/public", "person", true)).toBe(false);
    expect(repoPermission).not.toHaveBeenCalled();
  });
  it("requires write access to start work but permits authorized report reads", async () => {
    vi.mocked(installedRepo).mockResolvedValue("acme/review-agent");
    vi.mocked(repoPermission).mockResolvedValue("read");
    expect(await cliAccess("acme/review-agent", "person", true)).toBe(false);
    expect(await cliAccess("acme/review-agent", "person")).toBe(true);
    vi.mocked(repoPermission).mockResolvedValue("write");
    expect(await cliAccess("acme/review-agent", "person", true)).toBe(true);
  });
  it("never gives a production request the local development identity bypass", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EVE_DEV", "0");
    vi.mocked(installedRepo).mockResolvedValue("acme/review-agent");
    vi.mocked(repoPermission).mockResolvedValue("none");
    expect(await cliAccess("acme/review-agent", "local-dev", true)).toBe(false);
  });
  it("accepts only the server-assigned CLI identity, including Eve's legacy HTTP channel", () => {
    const session = {
      id: "session",
      auth: {
        current: {
          authenticator: "air-cli",
          attributes: { cliReviewId: "snapshot-id" },
        },
      },
    };
    expect(cliReviewId({ session, channel: { kind: "http" } })).toBe(
      "snapshot-id",
    );
    expect(cliReviewId({ session, channel: { kind: "channel:cli" } })).toBe(
      "snapshot-id",
    );
    expect(
      cliReviewId({
        session: { id: "session" },
        channel: { kind: "channel:cli" },
      }),
    ).toBeNull();
    expect(
      cliReviewId({
        session: {
          ...session,
          auth: {
            current: { ...session.auth.current, authenticator: "github" },
          },
        },
        channel: { kind: "channel:github" },
      }),
    ).toBeNull();
  });
});
