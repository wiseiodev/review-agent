import { z } from "zod";
import { sensitive } from "../../cli/snapshot.mjs";

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const path = z
  .string()
  .min(1)
  .max(1000)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      [...value].every(
        (character) =>
          character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
      ) &&
      value
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== "..") &&
      !sensitive(value),
  );
const content = z
  .string()
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
const files = z
  .array(
    z
      .object({
        path,
        mode: z.enum(["0", "100644", "100755"]),
        content: content.nullable(),
      })
      .strict(),
  )
  .max(1000);
// Files that Git marks linguist-generated. The CLI sends each blob's hash
// without its content, so the sandbox can rebuild the same tree.
const generated = z
  .array(
    z.object({ path, mode: z.enum(["100644", "100755"]), hash: sha }).strict(),
  )
  .min(1)
  .optional();
function checkEntries(
  manifest: {
    files: z.infer<typeof files>;
    generated?: z.infer<typeof generated>;
  },
  ctx: z.RefinementCtx,
) {
  const entries = [...manifest.files, ...(manifest.generated ?? [])];
  if (entries.length > 1000)
    ctx.addIssue({ code: "custom", message: "Too many changed files" });
  const paths = new Set<string>();
  for (const file of entries) {
    if (
      paths.has(file.path) ||
      ("content" in file && (file.mode === "0") !== (file.content === null))
    )
      ctx.addIssue({
        code: "custom",
        message: "Invalid or duplicate file entry",
      });
    paths.add(file.path);
  }
}
export const snapshotSchema = z
  .object({
    repo: z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/)
      .transform((value) => value.toLowerCase()),
    branch: z
      .string()
      .min(1)
      .max(250)
      .regex(/^\S+$/)
      .refine((value) =>
        [...value].every(
          (character) =>
            character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
        ),
      ),
    baseSha: sha,
    headSha: sha,
    treeSha: sha,
    mode: z.enum(["working", "committed", "staged"]),
    instructions: z.string().max(8000),
    predecessorId: z.string().uuid().optional(),
    // A full review that continues from no earlier review.
    fresh: z.literal(true).optional(),
    files: files.refine((entries) => entries.length > 0),
    generated,
    baseSnapshot: z
      .object({
        anchorSha: sha,
        treeSha: sha,
        commit: content,
        files,
        generated,
      })
      .strict()
      .superRefine(checkEntries)
      .optional(),
  })
  .strict()
  .superRefine(checkEntries)
  .refine((snapshot) => !(snapshot.fresh && snapshot.predecessorId), {
    message: "A fresh review names no predecessor.",
    path: ["fresh"],
  });
export type Snapshot = z.infer<typeof snapshotSchema>;

/** Head files left out, and head deletions of files that an unpublished base left out. */
export function notReviewed(snapshot: Snapshot) {
  const baseOmitted = new Set(
    snapshot.baseSnapshot?.generated?.map((file) => file.path),
  );
  return [
    ...(snapshot.generated ?? []).map((file) => file.path),
    ...snapshot.files
      .filter((file) => file.content === null && baseOmitted.has(file.path))
      .map((file) => file.path),
  ].sort();
}

export function matchesSnapshot(
  snapshot: { baseSha: string; treeSha: string },
  pr: { baseSha: string; treeSha: string },
) {
  return snapshot.baseSha === pr.baseSha && snapshot.treeSha === pr.treeSha;
}
