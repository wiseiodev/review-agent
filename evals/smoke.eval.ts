import { defineEval } from "eve/evals";

export default defineEval({
  async test(t) {
    const turn = await t.send(
      "Run `node --version; pnpm --version; start-postgres; psql -c 'show lc_collate' ; nproc` with bash and reply with the raw output only.",
    );
    t.log(turn.reply ?? "");
    t.succeeded();
    t.messageIncludes("v24.22.1");
  },
});
