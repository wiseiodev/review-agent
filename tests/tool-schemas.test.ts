import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { reviewMemory } from "../agent/lib/memory";

vi.mock("eve/tools", () => ({
  defineTool: (tool: unknown) => tool,
  disableTool: () => null,
}));
vi.mock("eve/memory", () => ({
  defineMemoryProvider: (provider: unknown) => provider,
}));

type Tool = { inputSchema?: z.ZodType } | null;

const maxLengths = (node: unknown): number[] => {
  if (Array.isArray(node)) return node.flatMap(maxLengths);
  if (!node || typeof node !== "object") return [];
  const own = "maxLength" in node ? [node.maxLength as number] : [];
  return [...own, ...Object.values(node).flatMap(maxLengths)];
};

describe("tool schemas", () => {
  const files = import.meta.glob<Tool>("../agent/tools/*.ts", {
    import: "default",
  });
  const memory = reviewMemory() as unknown as {
    tools(): Promise<Record<string, Tool>>;
  };
  const tools: Record<string, () => Promise<Tool>> = {
    ...files,
    reviews__recall: async () => (await memory.tools()).recall,
  };

  it.each(Object.keys(tools))(
    "%s declares no string maxLength above Bedrock's 10000 limit",
    async (name) => {
      const tool = await tools[name]();
      if (!tool?.inputSchema) return;
      // The AI SDK sends the model the input view of each tool schema.
      const schema = z.toJSONSchema(tool.inputSchema, { io: "input" });
      expect(maxLengths(schema).filter((n) => n > 10000)).toEqual([]);
    },
  );
});
