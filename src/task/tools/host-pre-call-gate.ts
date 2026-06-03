/**
 * server/engine/task/tools/host-pre-call-gate.ts
 *
 * Engine-side seam for "the host wants veto power over a tool call,
 * for cross-tool rules that don't fit the safety policy." Runs AFTER
 * the safety policy gate (so dangerLevel checks still fire first)
 * and BEFORE the tool handler.
 *
 * Use cases hosts wire this up for:
 *   - sequential workflow: "you must run checklist(X) before
 *     message(type=result)"
 *   - rate limiting across tool names
 *   - session-aware permission checks the rule-based policy can't
 *     model
 *
 * Host installs the callback at boot via `setHostPreCallGate`. If no
 * host installs one, `invokeHostPreCallGate` returns `{ allow: true }`
 * — the call proceeds untouched.
 *
 * Errors thrown from inside the host's callback are caught + surfaced
 * as a clean refusal, so a buggy host hook can't crash the task loop.
 */

export type HostGateDecision =
  | { allow: true }
  | { allow: false; reason: string };

export type HostPreCallGate = (call: {
  name: string;
  args: Record<string, unknown>;
  sessionId: number;
  taskId: number;
}) => Promise<HostGateDecision> | HostGateDecision;

let gate: HostPreCallGate | null = null;

export function setHostPreCallGate(fn: HostPreCallGate | null): void {
  gate = fn;
}

/**
 * Run the installed gate (if any) for one call. Returns:
 *   - `{ allow: true }` when no gate is installed OR the gate
 *     returned allow.
 *   - `{ allow: false, reason }` when the gate denied OR threw.
 *
 * The thrown-error path is defensive: a buggy host gate becomes a
 * single failed tool call (the LLM sees a clear refusal it can act
 * on), not a task-loop crash.
 */
export async function invokeHostPreCallGate(call: {
  name: string;
  args: Record<string, unknown>;
  sessionId: number;
  taskId: number;
}): Promise<HostGateDecision> {
  if (!gate) return { allow: true };
  try {
    const decision = await gate(call);
    if (!decision || typeof decision !== "object") return { allow: true };
    if (decision.allow === false) {
      return {
        allow: false,
        reason: String(decision.reason ?? "Tool call refused by host gate."),
      };
    }
    return { allow: true };
  } catch (err) {
    return {
      allow: false,
      reason: `Host pre-call gate threw: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

/** Test-only: clear the installed gate. */
export function _resetHostPreCallGateForTests(): void {
  gate = null;
}
