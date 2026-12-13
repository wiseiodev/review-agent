import { describe, expect, it } from "vitest";
import {
  type CliConfiguration,
  configurationHash,
} from "../agent/lib/cli-configuration";
import { type capture, matchesReview } from "../cli/snapshot.mjs";

const configuration: CliConfiguration = {
  gptRoute: "terra",
  profile: {
    sandboxVcpus: 4,
    nodeVersion: "24.22.1",
    packageManager: "pnpm@11.24.0",
    rustToolchain: null,
    installCommand: "pnpm install --frozen-lockfile",
    testCommand: null,
  },
  rules: [],
};

describe("CLI review configuration", () => {
  it("recognizes JSONB key reordering without losing changes to the selected model or runtime", () => {
    const restored = {
      rules: [],
      profile: {
        testCommand: null,
        installCommand: configuration.profile.installCommand,
        rustToolchain: null,
        packageManager: configuration.profile.packageManager,
        nodeVersion: configuration.profile.nodeVersion,
        sandboxVcpus: 4 as const,
      },
      gptRoute: "terra" as const,
    };
    expect(configurationHash(restored)).toBe(configurationHash(configuration));
    expect(configurationHash({ ...configuration, gptRoute: "sol" })).not.toBe(
      configurationHash(configuration),
    );
    expect(
      configurationHash({
        ...configuration,
        profile: { ...configuration.profile, testCommand: "pnpm test" },
      }),
    ).not.toBe(configurationHash(configuration));
  });
  it("matches a profile pinned before the Rust toolchain until a toolchain is set", () => {
    const { rustToolchain: _, ...older } = configuration.profile;
    const pinned = { ...configuration, profile: older } as CliConfiguration;
    expect(configurationHash(pinned)).toBe(configurationHash(configuration));
    expect(
      configurationHash({
        ...configuration,
        profile: { ...configuration.profile, rustToolchain: "1.99.1" },
      }),
    ).not.toBe(configurationHash(pinned));
  });
  it("does not treat changed scope, instructions, or unavailable configuration as a current review", () => {
    const snapshot: ReturnType<typeof capture> = {
      repo: "acme/review-agent",
      branch: "feature",
      baseSha: "b".repeat(40),
      headSha: "a".repeat(40),
      treeSha: "c".repeat(40),
      mode: "working",
      instructions: "Check withdrawals",
      files: [],
    };
    const review = { ...snapshot, configurationMatches: true };
    expect(matchesReview(snapshot, review)).toBe(true);
    expect(
      matchesReview(
        { ...snapshot, instructions: "Check authorization" },
        review,
      ),
    ).toBe(false);
    expect(matchesReview({ ...snapshot, mode: "staged" }, review)).toBe(false);
    expect(
      matchesReview(snapshot, { ...review, configurationMatches: false }),
    ).toBe(false);
    expect(
      matchesReview(snapshot, { ...review, configurationMatches: null }),
    ).toBe(false);
  });
});
