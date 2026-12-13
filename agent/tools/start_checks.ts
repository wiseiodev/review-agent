import { defineTool } from "eve/tools";
import { z } from "zod";
import { installResult } from "../lib/install";

// Marks that the review started its checks, after the install that the checkout
// started. agent/hooks/review-records.ts moves the head's check run to
// Verifying from this result, so the stage never depends on reading shell text.
export default defineTool({
  description:
    "Mark that this review is starting its checks on the checked-out head, and wait for the install that the checkout started, at most 180 seconds. Call it once, before your first test command. It starts no command. `install` gives the install's `exitCode`, its `seconds`, and the end of its `output`. When the install still runs after the wait, `install` gives `running` and its `folder`: wait for the folder's `exit` file, which holds the exit code and the seconds. Without `install` in the result, the checkout started none.",
  inputSchema: z.object({}),
  label: { start: () => "Start the checks" },
  async execute(_input, ctx) {
    const install = await installResult(ctx);
    return { started: true, ...(install && { install }) };
  },
});
