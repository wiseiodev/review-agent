import { defineMemory } from "eve/memory";
import { reviewMemory } from "../lib/memory";

// Memory for each review: earlier findings and escapes on the PR's files, and
// its area lessons. The scope resolver sees only the session and the channel,
// and an API review, such as an eval, names its repository in the message.
// So the slot has one scope, and the provider reads only the rows of the
// repository that the turn's review target names, as agent/lib/route.ts
// trusts that target. byPrincipal would turn memory off for the GitHub App.
export default defineMemory({
  provider: reviewMemory(),
  scope: "reviews",
});
