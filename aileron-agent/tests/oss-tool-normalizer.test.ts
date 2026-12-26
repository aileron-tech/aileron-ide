import { describe, expect, it } from "bun:test";
import {
  EventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Model,
} from "@mariozechner/pi-ai";
import {
  createOssNormalizedStreamFn,
  extractToolCallsFromAssistantText,
  inspectAndRepairJsonObject,
  normalizeAssistantMessageToolCalls,
  normalizeToolCallArguments,
  TOOL_NORMALIZER_ERROR_KEY,
  TRUNCATED_TOOL_ARGS_ERROR,
  validateBuiltInToolArgs,
} from "../src/oss-tool-normalizer.ts";
import { createStandaloneCodingTools } from "../src/tools.ts";

function makeAssistantMessage(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "toolUse",
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "nebius",
    model: "openai/gpt-oss-120b",
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: 0,
  };
}

describe("oss-tool-normalizer", () => {
  it("stitches orphan nameless split-chunk fragments from gpt-oss-120b and drops ghost blocks", () => {
    // Exact reproduction of gpt-oss-120b Nebius vLLM split-chunk bug:
    // Block 0: partial JSON cut off before closing `}\n"}`
    // Block 1: ghost block with id="", name="", trailing fragment
    const msg = makeAssistantMessage([
      {
        type: "toolCall",
        id: "chatcmpl-tool-814ce6538f32ed83",
        name: "read",
        arguments: { path: "billing/invoice.go", offset: 1 },
      },
      {
        type: "toolCall",
        id: "",
        name: "",
        arguments: { ":200}": "" },
      },
    ]);
    const rawByIndex = new Map<number, string>([
      [0, '{"path":"billing/invoice.go","offset":1,"limit"'],
      [1, ":200}"],
    ]);

    const res = normalizeAssistantMessageToolCalls(msg, rawByIndex);
    expect(res.stats.stitchedGhostFragments).toBe(1);
    expect(res.stats.droppedGhostBlocks).toBe(1);
    expect(res.message.content.length).toBe(1);
    const tc = res.message.content[0];
    expect(tc?.type).toBe("toolCall");
    if (tc?.type === "toolCall") {
      expect(tc.name).toBe("read");
      expect(tc.id).toBe("chatcmpl-tool-814ce6538f32ed83");
      expect(tc.arguments).toEqual({ path: "billing/invoice.go", offset: 1, limit: 200 });
    }
  });

  it("drops empty ghost blocks even when previous tool call was already valid JSON", () => {
    const msg = makeAssistantMessage([
      {
        type: "toolCall",
        id: "chatcmpl-tool-1",
        name: "bash",
        arguments: { command: "ls -R" },
      },
      {
        type: "toolCall",
        id: "",
        name: "",
        arguments: {},
      },
    ]);
    const rawByIndex = new Map<number, string>([
      [0, '{"command":"ls -R"}'],
      [1, ""],
    ]);

    const res = normalizeAssistantMessageToolCalls(msg, rawByIndex);
    expect(res.stats.droppedGhostBlocks).toBe(1);
    expect(res.message.content.length).toBe(1);
  });

  it("rejects empty CALL {} and missing required fields with crisp corrective error", () => {
    const emptyRead = validateBuiltInToolArgs("read", {});
    expect(emptyRead.tag).toBe("Err");
    if (emptyRead.tag === "Err") {
      expect(emptyRead.error).toBe(
        "Tool call 'read' had empty or missing arguments. Provide complete JSON arguments.",
      );
    }

    const emptyBash = validateBuiltInToolArgs("bash", { timeout: 30 });
    expect(emptyBash.tag).toBe("Err");
    if (emptyBash.tag === "Err") {
      expect(emptyBash.error).toContain("Tool call 'bash' had empty or missing arguments");
    }

    const emptyEdit = validateBuiltInToolArgs("edit", { path: "src/a.ts", oldText: "x" });
    expect(emptyEdit.tag).toBe("Err");
    if (emptyEdit.tag === "Err") {
      expect(emptyEdit.error).toContain("Tool call 'edit' had empty or missing arguments");
    }

    // Tools prepareArguments throws crisp error instead of passing {} blindly
    const tools = createStandaloneCodingTools("/tmp");
    const readTool = tools.find((t) => t.name === "read");
    expect(() => readTool?.prepareArguments?.({})).toThrow(
      "Tool call 'read' had empty or missing arguments. Provide complete JSON arguments.",
    );
  });

  it("rejects no-op edits where oldText === newText and suggests write", () => {
    const res = validateBuiltInToolArgs("edit", {
      path: "api/checkout_controller.py",
      oldText: "from infra import System",
      newText: "from infra import System",
    });
    expect(res.tag).toBe("Err");
    if (res.tag === "Err") {
      expect(res.error).toContain("No-op edit rejected");
      expect(res.error).toContain("write");
    }
  });

  it("normalizes OSS parameter aliases (cmd array, line_start/line_end, old_text/new_text)", () => {
    const bashNorm = normalizeToolCallArguments("bash", { cmd: ["bash", "lc", "ls -R"] });
    expect(bashNorm.normalized).toBe(true);
    expect(bashNorm.args).toEqual({ command: "ls -R" });

    const readNorm = normalizeToolCallArguments("read", {
      file_path: "packages/billing/src/invoice.ts",
      line_start: 10,
      line_end: 59,
    });
    expect(readNorm.normalized).toBe(true);
    expect(readNorm.args).toEqual({
      path: "packages/billing/src/invoice.ts",
      offset: 10,
      limit: 50,
    });

    const editNorm = normalizeToolCallArguments("edit", {
      file_path: "src/a.ts",
      old_text: "foo",
      new_text: "bar",
    });
    expect(editNorm.normalized).toBe(true);
    expect(editNorm.args).toEqual({ path: "src/a.ts", oldText: "foo", newText: "bar" });
  });

  it("detects truncated JSON args: recovers safe missing-brace read, rejects truncated mid-string edit", () => {
    // Missing closing brace on read -> safe recovery
    const readRepair = inspectAndRepairJsonObject('{"path":"src/index.ts","offset":1');
    expect(readRepair.tag).toBe("Repaired");
    if (readRepair.tag === "Repaired") {
      expect(readRepair.closedOpenString).toBe(false);
      expect(readRepair.value).toEqual({ path: "src/index.ts", offset: 1 });
    }

    const msgRead = makeAssistantMessage([
      { type: "toolCall", id: "tc1", name: "read", arguments: { path: "src/index.ts", offset: 1 } },
    ]);
    const normRead = normalizeAssistantMessageToolCalls(
      msgRead,
      new Map([[0, '{"path":"src/index.ts","offset":1']]),
    );
    expect(normRead.stats.repairedTruncatedCalls).toBe(1);
    expect(normRead.stats.rejectedTruncatedCalls).toBe(0);
    const tcRead = normRead.message.content[0];
    if (tcRead?.type === "toolCall") {
      expect(tcRead.arguments).toEqual({ path: "src/index.ts", offset: 1 });
    }

    // Truncated edit cut off mid-newText string -> MUST reject with actionable truncation error
    const msgEdit = makeAssistantMessage([
      {
        type: "toolCall",
        id: "tc2",
        name: "edit",
        arguments: { path: "src/a.ts", oldText: "return 1;", newText: "return 2;\n" },
      },
    ]);
    const normEdit = normalizeAssistantMessageToolCalls(
      msgEdit,
      new Map([[0, '{"path":"src/a.ts","oldText":"return 1;","newText":"return 2;\\n']]),
    );
    expect(normEdit.stats.rejectedTruncatedCalls).toBe(1);
    const tcEdit = normEdit.message.content[0];
    expect(tcEdit?.type).toBe("toolCall");
    if (tcEdit?.type === "toolCall") {
      expect(tcEdit.arguments[TOOL_NORMALIZER_ERROR_KEY]).toBe(TRUNCATED_TOOL_ARGS_ERROR);
      const val = validateBuiltInToolArgs("edit", tcEdit.arguments);
      expect(val.tag).toBe("Err");
      if (val.tag === "Err") {
        expect(val.error).toBe(TRUNCATED_TOOL_ARGS_ERROR);
      }
    }
  });

  it("recovers unclosed <tool_call> and <function=...> blocks from assistant text", () => {
    // 1. Unclosed <tool_call> with complete read JSON missing closing tag & brace
    const unclosedRead =
      'Let me inspect the file.\n<tool_call>{"name":"read","arguments":{"path":"src/app.ts","offset":1}';
    const r1 = extractToolCallsFromAssistantText(unclosedRead);
    expect(r1.recoveredCount).toBe(1);
    expect(r1.truncatedErrorCount).toBe(0);
    expect(r1.calls[0]?.name).toBe("read");
    expect(r1.calls[0]?.arguments).toEqual({ path: "src/app.ts", offset: 1 });

    // 2. Unclosed <tool_call> truncated mid-edit -> returns actionable recovery error instead of dying
    const truncatedEdit =
      '<tool_call>{"name":"edit","arguments":{"path":"src/app.ts","oldText":"a","newText":"function foo() {\\n  return 1;';
    const r2 = extractToolCallsFromAssistantText(truncatedEdit);
    expect(r2.recoveredCount).toBe(0);
    expect(r2.truncatedErrorCount).toBe(1);
    expect(r2.calls[0]?.name).toBe("edit");
    expect(r2.calls[0]?.arguments[TOOL_NORMALIZER_ERROR_KEY]).toBe(TRUNCATED_TOOL_ARGS_ERROR);

    // 3. Qwen XML `<function=read><parameter=path>...</parameter></function>` (unclosed </function>)
    const xmlRead = "<function=read><parameter=path>auth/session.go</parameter><parameter=offset>1</parameter>";
    const r3 = extractToolCallsFromAssistantText(xmlRead);
    expect(r3.recoveredCount).toBe(1);
    expect(r3.calls[0]?.name).toBe("read");
    expect(r3.calls[0]?.arguments).toEqual({ path: "auth/session.go", offset: 1 });

    // 4. End-to-end message normalization promotes text tag into stopReason="toolUse"
    const textMsg = makeAssistantMessage([{ type: "text", text: unclosedRead }], "stop");
    const normMsg = normalizeAssistantMessageToolCalls(textMsg);
    expect(normMsg.message.stopReason).toBe("toolUse");
    expect(normMsg.stats.recoveredTextTagCalls).toBe(1);
    expect(normMsg.message.content.some((b) => b.type === "toolCall")).toBe(true);
  });

  it("wraps streamFn to capture raw toolcall_delta strings and stitch split ghost chunks", async () => {
    const fakeStreamFn = () => {
      const stream = new EventStream<AssistantMessageEvent, AssistantMessage>(
        (e) => e.type === "done" || e.type === "error",
        (e) => (e.type === "done" ? e.message : (e as Extract<AssistantMessageEvent, { type: "error" }>).error),
      );
      const finalMsg = makeAssistantMessage([
        {
          type: "toolCall",
          id: "tc_live_1",
          name: "edit",
          arguments: { path: "src/a.ts", oldText: "x", newText: "function f() {\n  return 1;\n" },
        },
        {
          type: "toolCall",
          id: "",
          name: "",
          arguments: {},
        },
      ]);
      queueMicrotask(() => {
        stream.push({ type: "start", partial: finalMsg });
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: finalMsg });
        stream.push({
          type: "toolcall_delta",
          contentIndex: 0,
          delta: '{"path":"src/a.ts","oldText":"x","newText":"function f() {\\n  return 1;\\n',
          partial: finalMsg,
        });
        stream.push({ type: "toolcall_start", contentIndex: 1, partial: finalMsg });
        stream.push({
          type: "toolcall_delta",
          contentIndex: 1,
          delta: '}"}',
          partial: finalMsg,
        });
        stream.push({ type: "done", reason: "toolUse", message: finalMsg });
        stream.end(finalMsg);
      });
      return stream;
    };

    let observedStitched = 0;
    const wrapped = createOssNormalizedStreamFn(fakeStreamFn, (stats) => {
      observedStitched += stats.stitchedGhostFragments;
    });

    const dummyModel = {
      id: "openai/gpt-oss-120b",
      name: "openai/gpt-oss-120b",
      api: "openai-completions",
      provider: "nebius",
      baseUrl: "https://example.invalid/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 16384,
    } as Model<Api>;

    const outStream = await wrapped(dummyModel, { messages: [] });
    for await (const _ev of outStream) {
      // consume stream
    }
    const result = await outStream.result();
    expect(observedStitched).toBe(1);
    expect(result.content.length).toBe(1);
    const tc = result.content[0];
    expect(tc?.type).toBe("toolCall");
    if (tc?.type === "toolCall") {
      expect(tc.arguments).toEqual({
        path: "src/a.ts",
        oldText: "x",
        newText: "function f() {\n  return 1;\n}",
      });
    }
  });
});
