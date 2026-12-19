import { describe, expect, test } from "bun:test";
import type { ToolContext, ToolResult } from "../src/contracts";
import {
  boundToolContent,
  extractToolChannels,
  makeTool,
  ScopedToolRegistry,
} from "../src/tools/tool-make";
import { codeModeVmTool } from "../src/tools/code-mode-vm";
import { Op } from "../src/core/code-mode-vm";
import { HOST_CALL, runProgramWithTools } from "../src/core/code-mode-host-bridge";

const dummyCtx: ToolContext = {
  workspace: "/tmp/test-ws",
  sessionId: "sess-1",
};

describe("3-channel Tool.make contract", () => {
  test("returns separate data, content, and metadata while keeping output mirror", async () => {
    const tool = makeTool<{ files: string[]; count: number }>({
      name: "list_demo",
      description: "Demo 3-channel tool",
      parameters: { type: "object", properties: {} },
      async run() {
        return {
          data: { files: ["a.ts", "b.ts"], count: 2 },
          content: "Found 2 files: a.ts, b.ts",
          metadata: { badge: "2 files" },
        };
      },
    });

    const res = await tool.execute({}, dummyCtx);
    expect(res.ok).toBe(true);
    expect(res.output).toBe("Found 2 files: a.ts, b.ts");
    expect(res.content).toBe("Found 2 files: a.ts, b.ts");
    expect(res.data).toEqual({ files: ["a.ts", "b.ts"], count: 2 });
    expect(res.metadata).toEqual({ badge: "2 files" });

    const channels = extractToolChannels(res);
    expect(channels.data).toEqual({ files: ["a.ts", "b.ts"], count: 2 });
    expect(channels.content).toBe("Found 2 files: a.ts, b.ts");
    expect(channels.metadata).toEqual({ badge: "2 files" });
  });

  test("applies head+tail truncation and spool reference to oversized content while preserving full data", async () => {
    const bigText = "HEAD-START-" + "x".repeat(500) + "-TAIL-END";
    let spooledLen = 0;
    const tool = makeTool<{ items: number[] }>({
      name: "big_tool",
      description: "Big content tool",
      parameters: { type: "object", properties: {} },
      maxContentChars: 160,
      onSpill(full) {
        spooledLen = full.length;
        return "spills/demo.txt";
      },
      async run() {
        return {
          data: { items: [1, 2, 3, 4, 5] },
          content: bigText,
        };
      },
    });

    const res = await tool.execute({}, dummyCtx);
    expect(spooledLen).toBe(bigText.length);
    expect(res.data).toEqual({ items: [1, 2, 3, 4, 5] });
    expect(res.content!.length).toBeLessThanOrEqual(200);
    expect(res.content!).toContain("HEAD-START-");
    expect(res.content!).toContain("-TAIL-END");
    expect(res.content!).toContain("spills/demo.txt");
    expect(res.metadata?.truncated).toBe(true);
    expect(res.metadata?.spillRef).toBe("spills/demo.txt");
  });

  test("boundToolContent leaves short content untouched", () => {
    const b = boundToolContent("short", 128);
    expect(b.truncated).toBe(false);
    expect(b.text).toBe("short");
  });

  test("extractToolChannels parses JSON from legacy ToolResult", () => {
    const legacy: ToolResult = { ok: true, output: '{"status":"ready","n":7}' };
    const ch = extractToolChannels(legacy);
    expect(ch.data).toEqual({ status: "ready", n: 7 });
    expect(ch.content).toBe('{"status":"ready","n":7}');
  });

  test("codeModeVmTool emits 3-channel data, content, and metadata", async () => {
    const res = await codeModeVmTool.execute(
      { words: [Op.PUSH_INT, 20, Op.PUSH_INT, 22, Op.ADD, Op.RETURN] },
      dummyCtx,
    );
    expect(res.ok).toBe(true);
    expect(res.data).toEqual({ halted: "return", fuel: 9996, steps: 4, value: 42 });
    expect(res.metadata).toEqual({ halted: "return", fuel: 9996, steps: 4 });
    expect(res.content).toContain("value=42");
  });
});

describe("ScopedToolRegistry", () => {
  test("overlays existing tools and restores prior registration on dispose (LIFO)", async () => {
    const base = makeTool({
      name: "echo",
      description: "base",
      parameters: {},
      async run() {
        return { data: "base" };
      },
    });
    const overlay1 = makeTool({
      name: "echo",
      description: "overlay1",
      parameters: {},
      async run() {
        return { data: "overlay1" };
      },
    });
    const overlay2 = makeTool({
      name: "echo",
      description: "overlay2",
      parameters: {},
      async run() {
        return { data: "overlay2" };
      },
    });

    const reg = new ScopedToolRegistry([base]);
    expect(reg.get("echo")?.description).toBe("base");

    const d1 = reg.registerScoped(overlay1);
    expect(reg.get("echo")?.description).toBe("overlay1");

    const inside = await reg.withOverlay([overlay2], async () => {
      return reg.get("echo")?.description;
    });
    expect(inside).toBe("overlay2");
    expect(reg.get("echo")?.description).toBe("overlay1");

    d1();
    d1(); // idempotent
    expect(reg.get("echo")?.description).toBe("base");
  });

  test("runProgramWithTools unpacks 3-channel tool data into code_mode_vm and blocks __proto__", async () => {
    const metricsTool = makeTool<{ score: number; label: string }>({
      name: "get_metrics",
      description: "Returns structured metrics",
      parameters: {},
      async run(args) {
        const base = typeof args.input === "number" ? args.input : 0;
        return {
          data: { score: base + 10, label: "ok" },
          content: `Score is ${base + 10}`,
        };
      },
    });

    const okRes = await runProgramWithTools(
      {
        words: [Op.PUSH_INT, 32, HOST_CALL, 0, Op.GET_PROP, 1, Op.RETURN],
        consts: ["get_metrics", "score"],
      },
      { get_metrics: metricsTool },
      dummyCtx,
    );
    expect(okRes).toEqual({ kind: "done", value: 42 });

    const badRes = await runProgramWithTools(
      {
        words: [Op.PUSH_INT, 1, HOST_CALL, 0, Op.GET_PROP, 1, Op.RETURN],
        consts: ["get_metrics", "__proto__"],
      },
      { get_metrics: metricsTool },
      dummyCtx,
    );
    expect(badRes.kind).toBe("fault");
    if (badRes.kind === "fault") {
      expect(badRes.error).toContain("forbidden property access");
    }
  });
});
