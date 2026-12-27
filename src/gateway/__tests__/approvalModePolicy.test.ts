import { describe, expect, it } from "vitest";
import {
  approvalModeToSkipPermissions,
  buildRuntimeRestartResumePrompt,
  canSwitchApprovalToAuto,
  evaluateRuntimeApprovalSwitch,
  normalizeApprovalMode,
  resolveApproveAndEnableAutoState,
  resolveSessionApprovalMode,
  shouldAutoApproveToolCall,
  skipPermissionsToApprovalMode
} from "../../shared/approvalMode.js";

describe("approvalMode pure policy helpers", () => {
  it("normalizes approval modes and boolean helpers consistently", () => {
    expect(normalizeApprovalMode("auto")).toBe("auto");
    expect(normalizeApprovalMode("ask")).toBe("ask");
    expect(normalizeApprovalMode(true)).toBe("auto");
    expect(normalizeApprovalMode(false)).toBe("ask");
    expect(normalizeApprovalMode(undefined, "ask")).toBe("ask");
    expect(normalizeApprovalMode("invalid", "auto")).toBe("auto");
    expect(approvalModeToSkipPermissions("auto")).toBe(true);
    expect(approvalModeToSkipPermissions("ask")).toBe(false);
    expect(skipPermissionsToApprovalMode(true)).toBe("auto");
    expect(skipPermissionsToApprovalMode(false)).toBe("ask");
  });

  it("enforces strict priority: explicit > session override > global default > fallback", () => {
    // 1. Explicit skipPermissionPrompts overrides everything
    expect(resolveSessionApprovalMode({
      runtimeMode: "inkvoice",
      explicitSkipPermissionPrompts: false,
      explicitApprovalMode: "auto",
      sessionPreferenceSkip: true,
      globalDefaultSkip: true
    })).toEqual({
      skipPermissionPrompts: false,
      approvalMode: "ask",
      source: "explicit"
    });

    // 2. Explicit approvalMode overrides session & global
    expect(resolveSessionApprovalMode({
      runtimeMode: "inkvoice",
      explicitApprovalMode: "auto",
      sessionPreferenceSkip: false,
      globalDefaultSkip: false
    })).toEqual({
      skipPermissionPrompts: true,
      approvalMode: "auto",
      source: "explicit"
    });

    // 3. Persisted session preference beats global default (global changes must not overwrite active sessions)
    expect(resolveSessionApprovalMode({
      runtimeMode: "agy",
      sessionPreferenceSkip: false,
      globalDefaultSkip: true
    })).toEqual({
      skipPermissionPrompts: false,
      approvalMode: "ask",
      source: "session"
    });

    expect(resolveSessionApprovalMode({
      runtimeMode: "inkvoice",
      sessionPreferenceSkip: true,
      globalDefaultSkip: false
    })).toEqual({
      skipPermissionPrompts: true,
      approvalMode: "auto",
      source: "session"
    });

    // 4. New session with no session override inherits global default across all runtimes
    expect(resolveSessionApprovalMode({
      runtimeMode: "inkvoice",
      globalDefaultSkip: true
    })).toEqual({
      skipPermissionPrompts: true,
      approvalMode: "auto",
      source: "global_default"
    });

    expect(resolveSessionApprovalMode({
      runtimeMode: "codex",
      globalDefaultSkip: true
    })).toEqual({
      skipPermissionPrompts: true,
      approvalMode: "auto",
      source: "global_default"
    });

    // 5. Fallback defaults to safe ask mode
    expect(resolveSessionApprovalMode({
      runtimeMode: "inkvoice"
    })).toEqual({
      skipPermissionPrompts: false,
      approvalMode: "ask",
      source: "fallback"
    });
  });

  it("evaluates tool auto-approve policy cleanly for standalone whiteboard tools and CLI permissions", () => {
    expect(shouldAutoApproveToolCall("auto", "canvas.draw")).toBe(true);
    expect(shouldAutoApproveToolCall("ask", "canvas.draw")).toBe(false);

    expect(canSwitchApprovalToAuto({ toolName: "canvas.draw", payload: {}, title: "Approve canvas.draw" })).toBe(true);
    expect(canSwitchApprovalToAuto({ toolName: null, payload: { runtimeMode: "agy" }, title: "AGY · Run shell command" })).toBe(true);
  });

  it("handles one-click approve + auto-approve state transitions and idempotent concurrent calls", () => {
    // Pending normal approval + enableAutoApprove
    expect(resolveApproveAndEnableAutoState({
      currentStatus: "pending",
      decision: "approve",
      enableAutoApprove: true,
      isMandatoryTool: false
    })).toEqual({
      alreadyResolved: false,
      shouldResolveApproval: true,
      shouldEnableAutoApprove: true,
      shouldAutoApproveOtherPending: true
    });

    // Pending mandatory governance tool cannot enable auto-approve
    expect(resolveApproveAndEnableAutoState({
      currentStatus: "pending",
      decision: "approve",
      enableAutoApprove: true,
      isMandatoryTool: true
    })).toEqual({
      alreadyResolved: false,
      shouldResolveApproval: true,
      shouldEnableAutoApprove: false,
      shouldAutoApproveOtherPending: false
    });

    // Deny never enables auto-approve
    expect(resolveApproveAndEnableAutoState({
      currentStatus: "pending",
      decision: "deny",
      enableAutoApprove: true,
      isMandatoryTool: false
    })).toEqual({
      alreadyResolved: false,
      shouldResolveApproval: true,
      shouldEnableAutoApprove: false,
      shouldAutoApproveOtherPending: false
    });

    // Already approved / denied / expired returns idempotent no-op
    expect(resolveApproveAndEnableAutoState({
      currentStatus: "approved",
      decision: "approve",
      enableAutoApprove: true,
      isMandatoryTool: false
    })).toEqual({
      alreadyResolved: true,
      shouldResolveApproval: false,
      shouldEnableAutoApprove: false,
      shouldAutoApproveOtherPending: false
    });
  });

  it("decides live update vs process restart + native session resume per runtime", () => {
    // No active turn -> noop
    expect(evaluateRuntimeApprovalSwitch({
      runtimeMode: "agy",
      previousSkip: true,
      nextSkip: false,
      processStartedWithSkip: true,
      hasActiveTurn: false,
      hasNativeSession: true,
      promptSubmitted: true
    }).action).toBe("noop");

    // InkVoice and Pi never require process restart
    expect(evaluateRuntimeApprovalSwitch({
      runtimeMode: "inkvoice",
      previousSkip: true,
      nextSkip: false,
      processStartedWithSkip: true,
      hasActiveTurn: true,
      hasNativeSession: false,
      promptSubmitted: true
    }).action).toBe("live_update");

    expect(evaluateRuntimeApprovalSwitch({
      runtimeMode: "pi",
      previousSkip: true,
      nextSkip: false,
      processStartedWithSkip: true,
      hasActiveTurn: true,
      hasNativeSession: true,
      promptSubmitted: true
    }).action).toBe("live_update");

    // AGY & Codex ask -> auto handled live by gateway permission callback without interrupting tools
    expect(evaluateRuntimeApprovalSwitch({
      runtimeMode: "agy",
      previousSkip: false,
      nextSkip: true,
      processStartedWithSkip: false,
      hasActiveTurn: true,
      hasNativeSession: true,
      promptSubmitted: true
    }).action).toBe("live_update");

    expect(evaluateRuntimeApprovalSwitch({
      runtimeMode: "codex",
      previousSkip: false,
      nextSkip: true,
      processStartedWithSkip: false,
      hasActiveTurn: true,
      hasNativeSession: true,
      promptSubmitted: true
    }).action).toBe("live_update");

    // AGY & Codex started with skip=true switching back to ask MUST restart/re-issue with updated args
    expect(evaluateRuntimeApprovalSwitch({
      runtimeMode: "agy",
      previousSkip: true,
      nextSkip: false,
      processStartedWithSkip: true,
      hasActiveTurn: true,
      hasNativeSession: true,
      promptSubmitted: true
    }).action).toBe("restart_and_resume");

    expect(evaluateRuntimeApprovalSwitch({
      runtimeMode: "codex",
      previousSkip: true,
      nextSkip: false,
      processStartedWithSkip: true,
      hasActiveTurn: true,
      hasNativeSession: true,
      promptSubmitted: true
    }).action).toBe("restart_and_resume");

    // AGY started with skip=false, toggled to true then back to false -> process never had flag, so live_update suffices
    expect(evaluateRuntimeApprovalSwitch({
      runtimeMode: "agy",
      previousSkip: true,
      nextSkip: false,
      processStartedWithSkip: false,
      hasActiveTurn: true,
      hasNativeSession: true,
      promptSubmitted: true
    }).action).toBe("live_update");
  });

  it("constructs anti-replay resume prompts when native session exists and replays original prompt only if unsubmitted", () => {
    const withNative = buildRuntimeRestartResumePrompt({
      originalPrompt: "Run tests and edit foo.ts",
      hasNativeSession: true,
      promptSubmitted: true,
      nextSkipPermissionPrompts: false,
      executedTools: [
        { title: "Run npm test", status: "completed", detail: "npm test" },
        { title: "Run npm test", status: "completed", detail: "npm test" },
        { title: "Edit src/foo.ts", status: "completed", detail: "src/foo.ts" }
      ]
    });
    expect(withNative.replayedOriginalPrompt).toBe(false);
    expect(withNative.skippedToolsCount).toBe(2);
    expect(withNative.prompt).not.toContain("Run tests and edit foo.ts");
    expect(withNative.prompt).toContain("DO NOT replay");
    expect(withNative.prompt).toContain("Run npm test");
    expect(withNative.prompt).toContain("Edit src/foo.ts");

    const beforeSubmit = buildRuntimeRestartResumePrompt({
      originalPrompt: "Run tests and edit foo.ts",
      hasNativeSession: true,
      promptSubmitted: false,
      nextSkipPermissionPrompts: false,
      executedTools: []
    });
    expect(beforeSubmit.replayedOriginalPrompt).toBe(true);
    expect(beforeSubmit.prompt).toBe("Run tests and edit foo.ts");
  });
});
