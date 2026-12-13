import { defineHook } from "eve/hooks";
import { stopSandbox } from "../lib/sandbox";

// Stops the sandbox at the end of each turn that opened it.
export default defineHook({
  events: {
    "turn.settled": (event, ctx) => stopSandbox(ctx, event.data.turnId),
  },
});
