import { Sandbox } from "@vercel/sandbox";
import { defineEvalConfig } from "eve/evals";
import { gatewayTags } from "../agent/lib/route";

// The sessions that the run's evals started.
const sessionIds = new Set<string>();

/**
 * Deletes the sandbox of each session that the run's evals started, with the
 * sandbox's snapshots. Eve tags each session's sandbox with its session ID.
 * Teardown runs after the local server and its sandboxes stop, so no eval
 * session runs again. A failed delete gets one retry. When it fails again,
 * teardown throws, so the eval command fails and names the count.
 */
async function deleteSandboxes() {
  const remove = async (sessionId: string) => {
    for await (const { name } of await Sandbox.list({ tags: { sessionId } })) {
      const sandbox = await Sandbox.get({ name, resume: false });
      await sandbox.delete({ deleteOrphanSnapshots: true });
    }
  };
  const results = await Promise.allSettled(
    [...sessionIds].map((id) => remove(id).catch(() => remove(id))),
  );
  const failed = results.filter((r) => r.status === "rejected").length;
  if (failed > 0) {
    throw new Error(
      `Could not delete the sandboxes of ${failed} eval sessions. Their snapshots expire after 30 days.`,
    );
  }
}

export default defineEvalConfig({
  // The judges run in the eval runner, which loads this file before it sets
  // EVE_EVALUATION, so the tag names the eval.
  judge: {
    modelOptions: {
      providerOptions: {
        gateway: { tags: gatewayTags({ environment: "eval" }) },
      },
    },
  },
  reporters: [
    {
      onRunStart() {},
      onEvalComplete({ result }) {
        for (const { sessionId } of result.sessions ?? []) {
          if (sessionId) sessionIds.add(sessionId);
        }
      },
      onRunComplete() {},
    },
  ],
  teardown: deleteSandboxes,
});
