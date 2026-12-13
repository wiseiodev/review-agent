import { describe, expect, it } from "vitest";
import { withVerifyFull } from "../agent/lib/db/client";

const neon =
  "postgresql://user:secret@ep-x-pooler.us-east-1.aws.neon.tech/neondb";

describe("withVerifyFull", () => {
  it.each(["prefer", "require", "verify-ca"])(
    "replaces sslmode=%s, which pg 8 treats as verify-full",
    (sslmode) => {
      expect(
        withVerifyFull(`${neon}?channel_binding=require&sslmode=${sslmode}`),
      ).toBe(`${neon}?channel_binding=require&sslmode=verify-full`);
    },
  );

  it("leaves a malformed URL for pg to reject without the password", () => {
    expect(
      withVerifyFull("postgresql://user:secret@host:port/db?sslmode=require"),
    ).toBe("postgresql://user:secret@host:port/db?sslmode=verify-full");
  });

  it("keeps a mode that does not check the certificate", () => {
    expect(withVerifyFull(`${neon}?sslmode=disable`)).toBe(
      `${neon}?sslmode=disable`,
    );
  });
});
