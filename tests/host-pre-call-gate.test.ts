/**
 * tests/host-pre-call-gate.test.ts
 *
 * Coverage for the optional host pre-call gate (see
 * `src/task/tools/host-pre-call-gate.ts`). The unit tests exercise
 * the dispatcher directly; the integration test drives a full agent
 * run and asserts the gate's refusal lands as the tool_result.
 *
 * No network. `MemoryAgentPersistence` keeps the suite fast.
 */

import { afterEach, describe, it } from "node:test";
import { strict as assert } from "node:assert";

import {
  _resetHostPreCallGateForTests,
  invokeHostPreCallGate,
  setHostPreCallGate,
} from "../src/task/tools/host-pre-call-gate.js";

// ─── Unit: dispatcher behaviour ─────────────────────────────────────────────

describe("invokeHostPreCallGate", () => {
  afterEach(() => {
    _resetHostPreCallGateForTests();
  });

  it("returns allow:true when no gate is installed", async () => {
    const decision = await invokeHostPreCallGate({
      name: "any_tool",
      args: {},
      sessionId: 1,
      taskId: 1,
    });
    assert.deepEqual(decision, { allow: true });
  });

  it("passes the call through to the installed gate", async () => {
    let seen: { name: string; args: Record<string, unknown> } | null = null;
    setHostPreCallGate((call) => {
      seen = { name: call.name, args: call.args };
      return { allow: true };
    });
    await invokeHostPreCallGate({
      name: "message",
      args: { type: "result", text: "ok" },
      sessionId: 7,
      taskId: 42,
    });
    assert.ok(seen !== null, "gate should have been called");
    assert.equal(seen!.name, "message");
    assert.deepEqual(seen!.args, { type: "result", text: "ok" });
  });

  it("returns the gate's deny envelope verbatim", async () => {
    setHostPreCallGate(() => ({
      allow: false,
      reason: "Run checklist(ship) first.",
    }));
    const decision = await invokeHostPreCallGate({
      name: "message",
      args: { type: "result" },
      sessionId: 1,
      taskId: 1,
    });
    assert.deepEqual(decision, {
      allow: false,
      reason: "Run checklist(ship) first.",
    });
  });

  it("treats a thrown gate as a deny with the error message as reason", async () => {
    setHostPreCallGate(() => {
      throw new Error("host gate is buggy");
    });
    const decision = await invokeHostPreCallGate({
      name: "message",
      args: {},
      sessionId: 1,
      taskId: 1,
    });
    assert.equal(decision.allow, false);
    if (decision.allow === false) {
      assert.match(decision.reason, /host gate is buggy/);
    }
  });

  it("awaits async gates", async () => {
    setHostPreCallGate(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { allow: false, reason: "after a tick" };
    });
    const decision = await invokeHostPreCallGate({
      name: "x",
      args: {},
      sessionId: 1,
      taskId: 1,
    });
    assert.equal(decision.allow, false);
    if (decision.allow === false) {
      assert.equal(decision.reason, "after a tick");
    }
  });

  it("substitutes a default reason when the host returns deny with no reason", async () => {
    setHostPreCallGate(() => ({ allow: false }) as { allow: false; reason: string });
    const decision = await invokeHostPreCallGate({
      name: "x",
      args: {},
      sessionId: 1,
      taskId: 1,
    });
    assert.equal(decision.allow, false);
    if (decision.allow === false) {
      assert.equal(decision.reason, "Tool call refused by host gate.");
    }
  });

  it("treats a non-object gate return as allow (defensive)", async () => {
    // @ts-expect-error — deliberately wrong shape
    setHostPreCallGate(() => 42);
    const decision = await invokeHostPreCallGate({
      name: "x",
      args: {},
      sessionId: 1,
      taskId: 1,
    });
    assert.deepEqual(decision, { allow: true });
  });
});

// ─── Integration: refusal flows through executeAndPersist ────────────────────
//
// The full pipeline test stubs the LLM to issue one tool call that the
// host gate denies, then asserts the persisted tool_result content is
// the gate's reason text and that the loop didn't crash. Mirrors the
// engine-facade integration tests' fetch-stubbing technique.

import {
  createHukoEngineSync,
  MemoryAgentPersistence,
  type Provider,
} from "../src/index.js";

type FetchFn = typeof globalThis.fetch;
let originalFetch: FetchFn | null = null;

type StreamScript = {
  content?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
};

function buildSSEResponse(script: StreamScript): string {
  const lines: string[] = [];
  if (script.content !== undefined) {
    lines.push(`data: ${JSON.stringify({ choices: [{ delta: { content: script.content } }] })}`);
  }
  for (const [idx, call] of (script.toolCalls ?? []).entries()) {
    lines.push(
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: idx,
                  id: call.id,
                  function: { name: call.name, arguments: call.arguments },
                },
              ],
            },
          },
        ],
      })}`,
    );
  }
  if (script.usage) {
    lines.push(`data: ${JSON.stringify({ choices: [], usage: script.usage })}`);
  }
  lines.push("data: [DONE]");
  return lines.map((l) => `${l}\n\n`).join("");
}

function queueOpenAIResponses(scripts: StreamScript[]): void {
  const queue = [...scripts];
  if (originalFetch === null) originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    const script = queue.shift();
    if (script === undefined) {
      throw new Error("test fetch stub exhausted");
    }
    return new Response(buildSSEResponse(script), {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  }) as FetchFn;
}

function fakeProvider(): Provider {
  return {
    protocol: "openai",
    baseUrl: "http://example.test",
    apiKey: "test-key",
    modelId: "test-model",
    toolCallMode: "native",
    thinkLevel: "off",
    contextWindow: 8000,
  };
}

describe("beforeToolCall — denied calls land as tool_result without crashing the loop", () => {
  afterEach(() => {
    if (originalFetch !== null) {
      globalThis.fetch = originalFetch;
      originalFetch = null;
    }
    _resetHostPreCallGateForTests();
  });

  it("synthesizes the gate's reason as the tool_result content", async () => {
    // Turn 1: assistant requests message(type=result). Gate refuses.
    // Turn 2: assistant gives up and replies bare-content; the loop
    //         terminates without another tool call.
    queueOpenAIResponses([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "message",
            arguments: JSON.stringify({ type: "result", text: "done" }),
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
      {
        content: "Acknowledged.",
        usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
      },
    ]);

    const persistence = new MemoryAgentPersistence();
    const engine = createHukoEngineSync({
      persistence,
      hostHooks: {
        bestPracticesProvider: null,
        beforeToolCall: (call) => {
          if (call.name === "message" && call.args["type"] === "result") {
            return {
              allow: false,
              reason: "Run checklist(ship) before delivering a result.",
            };
          }
          return { allow: true };
        },
      },
    });
    const sessionId = await engine.createSession({ title: "host-gate" });
    const agent = engine.createAgent({
      name: "host-gate-test",
      sessionId,
      defaultProvider: fakeProvider(),
    });

    const result = await agent.runTurn({ message: "hello" });
    // Task must complete cleanly — the loop survives a host-gate deny.
    assert.equal(result.status, "done");

    // The replayed history should show:
    //   user → assistant(tool_call) → tool(refusal text) → assistant(bare)
    const history = await persistence.loadInitialContext(result.sessionId, "chat");
    const toolEntry = history.find((e) => e.role === "tool");
    assert.ok(toolEntry, "expected a tool_result entry from the denied call");
    assert.match(
      toolEntry!.content,
      /Run checklist\(ship\) before delivering a result\./,
    );
  });
});
