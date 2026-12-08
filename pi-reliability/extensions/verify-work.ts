import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { checkArtifact } from "./artifact-check.ts";

const reviewDeadlineMs = 30_000;
const delegation = "prompt-template:subagent";
const originalTaskLimit = 12_000;
const artifactCheck = "Verify the derived artifact against the source and the requested output contract. Choose one decisive requirement, use check_artifact to test it against the saved file, and fix any discrepancy. For computed values or record counts, derive the expectation independently from the source using a permitted command.";
const replayCheck = "Verify the script's delivered files. Run the final entry point if it has changed, then check that it creates every required output. Use check_artifact with generated: true and the requested content checks for the output. Separately check the saved script for explicitly required and forbidden tool tokens. Inspect matches in context. Treat an exit code as one check only.";
const shellScript = /\.(?:sh|ps1|bat|cmd)$/iu;
const scriptInvocation = /(?:^|[;&|\r\n])\s*(?:bash|sh|node|python3?|pwsh|powershell)(?:\.exe)?[ \t]+(?:-File[ \t]+)?("[^"]+"|'[^']+'|[^\s;&|<>]+)/giu;
const scriptRedirection = /(?:^|[^>])>(?![>&|])\s*("[^"]+"|'[^']+'|[^\s;&|<>]+)/giu;
const testFailure = /^\s*(?:not ok\b|(?:test|check)\b[^\r\n]{0,120}\b(?:failed|fail)\b|(?:AssertionError|FAIL|FAILED)[: \t])/imu;
const reviewVerdict = /^Verdict:\s*(supported|disagrees|unresolved)\s*$/im;

const guidance = [
  "Identify the deliverables, critical constraints, and evidence needed before acting.",
  "Before finalizing, check the actual result against the task, including format and relevant edge cases.",
  "Use verify_work once if a material ambiguity, conflict, inconsistency, or consequential verification gap survives a reasonable local check and an independent review could help.",
  "Use direct checks for routine work. Ask the user when only they can resolve missing intent.",
  "Treat review findings as hypotheses. Recheck disagreements against evidence, fix supported issues, and disclose unresolved uncertainty in the appropriate response channel.",
].join(" ");

function workspacePath(cwd: string, path: string) {
  const absolute = resolve(cwd, path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function isWorkspaceRelative(path: string) {
  return Boolean(path) && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

function invokedScript(command: string) {
  for (const match of command.matchAll(scriptInvocation)) {
    const argument = match[1].replace(/^['"]|['"]$/gu, "");
    if (!argument.startsWith("-") && /\.(?:sh|py|[cm]?js|ps1|bat|cmd)$/iu.test(argument)) return argument;
  }
}

function redirectedScript(command: string) {
  for (const match of command.matchAll(scriptRedirection)) {
    const argument = match[1].replace(/^['"]|['"]$/gu, "");
    if (shellScript.test(argument)) return argument;
  }
}

function report(status: string, text: string, diagnostics?: {
  reviewPhase: string;
  elapsedMs: number;
  packageStatus?: string;
  reviewMode?: "artifacts" | "candidate";
}) {
  return { content: [{ type: "text" as const, text }], details: { status, ...diagnostics } };
}

async function isDelegationAvailable(pi: ExtensionAPI) {
  if (pi.getAllTools().some((tool) => tool.name === "subagent")) return true;

  // The benchmark can hide package tools while keeping its delegation API active.
  const requestId = randomUUID();
  return await new Promise<boolean>((done) => {
    const finish = (available: boolean) => {
      clearTimeout(timer);
      unsubscribe();
      done(available);
    };
    const timer = setTimeout(() => finish(false), 500);
    const unsubscribe = pi.events.on(`subagents:rpc:v1:reply:${requestId}`, (reply) => {
      finish((reply as { success?: boolean } | null)?.success === true);
    });
    pi.events.emit("subagents:rpc:v1:request", { version: 1, requestId, method: "ping" });
  });
}

export default function (pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  const adaptive = process.env.PI_VERIFY_ADAPTIVE === "1";
  const workerBudgetMs = Number(process.env.PI_VERIFY_WORKER_BUDGET_MS) || Infinity;
  let turn: {
    task: string;
    attempted: boolean;
    reminded: boolean;
    toolErrors: Map<string, number>;
    startedAt: number;
    checkpointed: boolean;
    uncheckedPaths: Set<string>;
    sourcePaths: Set<string>;
    writtenPaths: Set<string>;
    derivedPath?: string;
    derivedVerifiedAt?: number;
    scriptPath?: string;
    replayStartedAt?: number;
    replayCalls: Map<string, number>;
    replayReminded: boolean;
    outputChecked: boolean;
    scriptTokenEvidence: Map<string, number | undefined>;
  } | undefined;

  pi.on("before_agent_start", (event) => {
    if (event.messageType !== "user") return;
    turn = {
      task: event.prompt,
      attempted: false,
      reminded: false,
      toolErrors: new Map(),
      startedAt: Date.now(),
      checkpointed: false,
      uncheckedPaths: new Set(),
      sourcePaths: new Set(),
      writtenPaths: new Set(),
      replayCalls: new Map(),
      replayReminded: false,
      outputChecked: false,
      scriptTokenEvidence: new Map(),
    };
  });

  if (adaptive) {
    pi.on("tool_call", (event) => {
      if (!turn || (event.toolName !== "bash" && event.toolName !== "powershell")) return;
      if (typeof event.input.command === "string" && invokedScript(event.input.command)) {
        turn.replayCalls.set(event.toolCallId, Date.now());
      }
    });
  }

  pi.on("tool_result", (event, ctx) => {
    if (!turn || event.toolName === "verify_work" || event.parentToolCallId) return;
    const withHint = (text: string) => ({
      content: [...event.content, { type: "text" as const, text }],
      structuredContent: event.structuredContent,
    });
    const shell = event.toolName === "bash" || event.toolName === "powershell";
    const replayStartedAt = turn.replayCalls.get(event.toolCallId);
    turn.replayCalls.delete(event.toolCallId);
    const reportedFailure = adaptive && shell && event.content.some((part) =>
      part.type === "text" && testFailure.test(part.text));

    if (event.isError || reportedFailure) {
      const failures = (turn.toolErrors.get(event.toolName) ?? 0) + 1;
      turn.toolErrors.set(event.toolName, failures);
      if (turn.reminded || (failures < 2 && !reportedFailure)) return;

      turn.reminded = true;
      return withHint(reportedFailure
        ? "The command output reports a test failure. Isolate one failing requirement with an assertion that exits nonzero on failure. Fix or report that failure before broadening the debug run."
        : "This tool has repeatedly failed. Isolate the first error with a minimal reproducible check before retrying. If a consequential uncertainty survives and the time budget allows, consider verify_work.");
    }
    turn.toolErrors.delete(event.toolName);
    if (!adaptive) return;

    if (event.toolName === "check_artifact" && typeof event.input.path === "string") {
      const details = event.details as {
        status?: string;
        modifiedAtMs?: number;
        contentChecked?: boolean;
        tokenChecks?: boolean;
      } | undefined;
      const path = workspacePath(ctx.cwd, event.input.path);
      const generated = event.input.generated === true;
      if (details?.status === "passed" && generated &&
          (turn.replayStartedAt === undefined || path === turn.scriptPath ||
            details.modifiedAtMs === undefined || details.modifiedAtMs < turn.replayStartedAt)) {
        turn.outputChecked = false;
        return {
          content: [{ type: "text", text: "File checks passed. Generation is unverified. Confirm the final script writes this output during a fresh replay." }],
          details: { ...details, status: "unverified" },
        };
      }
      if (details?.tokenChecks && (path === turn.scriptPath || shellScript.test(path))) {
        turn.scriptTokenEvidence.set(path, details.status === "passed" ? details.modifiedAtMs : undefined);
      }
      if (path === turn.derivedPath && details?.contentChecked) {
        turn.derivedVerifiedAt = details.status === "passed" ? details.modifiedAtMs : undefined;
      }
      if (details?.status === "passed") {
        turn.uncheckedPaths.delete(path);
        if (generated) turn.outputChecked = true;
      } else if (generated) {
        turn.outputChecked = false;
      }
      return;
    }

    if (shell && typeof event.input.command === "string") {
      const command = event.input.command;
      const redirection = redirectedScript(command);
      if (redirection) {
        turn.scriptPath = workspacePath(ctx.cwd, redirection);
        turn.replayStartedAt = undefined;
        turn.outputChecked = false;
      }
      const commandPath = invokedScript(command);
      if (commandPath) {
        const path = workspacePath(ctx.cwd, commandPath);
        if (path === turn.scriptPath || shellScript.test(path) ||
            turn.writtenPaths.has(path) || turn.sourcePaths.size >= 2) {
          turn.scriptPath = path;
          turn.replayStartedAt = replayStartedAt;
          turn.outputChecked = false;
        }
      }
      if ((!redirection && !commandPath) || !turn.scriptPath ||
          turn.replayReminded ||
          Date.now() - turn.startedAt + 15_000 >= workerBudgetMs) return;
      turn.replayReminded = true;
      return withHint(replayCheck);
    }

    if (typeof event.input.path !== "string") return;
    const path = workspacePath(ctx.cwd, event.input.path);
    if (event.toolName === "read") {
      if (basename(path).toLowerCase() !== "skill.md" && !turn.writtenPaths.has(path)) {
        turn.sourcePaths.add(path);
      }
      turn.uncheckedPaths.delete(path);
      return;
    }
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    turn.writtenPaths.add(path);
    turn.uncheckedPaths.add(path);
    if (path === turn.derivedPath) turn.derivedVerifiedAt = undefined;

    if (path === turn.scriptPath || shellScript.test(path)) {
      turn.scriptPath = path;
      turn.replayStartedAt = undefined;
      turn.outputChecked = false;
      if (turn.replayReminded || Date.now() - turn.startedAt + 15_000 >= workerBudgetMs) return;
      turn.replayReminded = true;
      return withHint(replayCheck);
    }

    const hasSeparateSource = turn.sourcePaths.size > Number(turn.sourcePaths.has(path));
    if (event.toolName !== "write" || turn.derivedPath || !hasSeparateSource) return;
    if (Date.now() - turn.startedAt + 15_000 >= workerBudgetMs) return;

    turn.derivedPath = path;
    return withHint(artifactCheck);
  });

  if (adaptive) {
    pi.registerTool(checkArtifact);
    pi.on("agent_before_settle", async (event) => {
      if (!turn || event.outcome !== "completed" || event.continue) return;

      let uncheckedDerived = turn.derivedPath !== undefined;
      if (turn.derivedPath && turn.derivedVerifiedAt !== undefined) {
        const info = await stat(turn.derivedPath).catch(() => undefined);
        uncheckedDerived = info?.mtimeMs !== turn.derivedVerifiedAt;
      }
      const tokenEvidence = await Promise.all([...turn.scriptTokenEvidence].map(async ([path, checkedAt]) => {
        if (checkedAt === undefined) return false;
        const info = await stat(path).catch(() => undefined);
        return info?.mtimeMs === checkedAt;
      }));
      const scriptConstraintsUnchecked = tokenEvidence.includes(false);
      if (turn.checkpointed || Date.now() - turn.startedAt + 45_000 >= workerBudgetMs) {
        if (uncheckedDerived || scriptConstraintsUnchecked) {
          return {
            entries: [...event.entries, {
              type: "custom",
              customType: "verify-work-verification-gap",
              data: { reason: scriptConstraintsUnchecked ? "script_constraints_unchecked" : "derived_content_unchecked" },
            }],
          };
        }
        return;
      }
      const uncheckedMultiple = turn.uncheckedPaths.size >= 2;
      const repeatedError = [...turn.toolErrors.values()].some((count) => count >= 2);
      const scriptUnverified = turn.scriptPath !== undefined && !turn.outputChecked;
      const issue = scriptConstraintsUnchecked
        ? "The saved script still needs a passing check of its tool constraints. Resolve the concrete violation, replay the corrected script, and check the generated output again."
        : scriptUnverified ? replayCheck
        : uncheckedDerived ? "The derived artifact has no passing content assertion after the last write. Use check_artifact with a concrete requirement taken from the request or independently derived from the source."
        : uncheckedMultiple ? "Several changed artifacts still have no observed check after the last write."
        : repeatedError ? "Repeated tool failures are still unresolved in this turn."
        : undefined;
      if (!issue) return;
      turn.checkpointed = true;
      return {
        entries: [...event.entries, {
          type: "custom_message",
          customType: "verify-work-checkpoint",
          content: `${issue} Before finishing, run one small check against the original requirements. Correct any discrepancy the check finds. If the check cannot run, state the limitation and stop.`,
          display: false,
        }],
        continue: true,
      };
    });
  }

  pi.registerTool(defineTool({
    name: "verify_work",
    label: "Review uncertain work",
    description: "Request one independent review of a consequential issue that remains after local checks.",
    promptGuidelines: [adaptive
      ? "Check the delivered result against the request. Use verify_work only for a consequential issue still unresolved after a direct check."
      : guidance],
    parameters: Type.Object({
      indicator: Type.Union([
        Type.Literal("ambiguous_requirement"),
        Type.Literal("competing_approaches"),
        Type.Literal("conflicting_evidence"),
        Type.Literal("inconsistent_result"),
        Type.Literal("missing_validation"),
        Type.Literal("resolved"),
      ]),
      issue: Type.String({ maxLength: 2_000, description: "What uncertainty remains and why it could change the result." }),
      checks: Type.String({ maxLength: 3_000, description: "Local checks and their observations, or why a check could not run." }),
      candidate: Type.Optional(Type.String({ maxLength: 4_000, description: "Current result or competing options for review when there are no artifact paths." })),
      artifacts: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1_024 }), {
        maxItems: 6, description: "Workspace input and output paths for independent artifact review.",
      })),
    }),
    async execute(_id, params, signal, _update, ctx) {
      if (params.indicator === "resolved") {
        return report("skipped", "The issue is resolved by local evidence. No independent review was started.");
      }
      if (!turn || !params.issue.trim() || !params.checks.trim() ||
          (!params.candidate?.trim() && !params.artifacts?.length)) {
        return report("unavailable", "Review requires a user task, a material issue, local check evidence, and a candidate or options.");
      }
      if (turn.attempted) {
        return report("skipped", "This turn has already attempted review. Use direct evidence and disclose any unresolved issue.");
      }
      if (!turn.task.trim() || turn.task.length > originalTaskLimit || !ctx.model) {
        return report("unavailable", "The original task is empty or too long, or the current model is unavailable. Verify the issue locally or state the limitation.");
      }

      let artifacts: string[] = [];
      if (params.artifacts?.length) {
        try {
          const root = await realpath(ctx.cwd);
          artifacts = await Promise.all(params.artifacts.map(async (path) => {
            const absolute = resolve(root, path);
            if (!isWorkspaceRelative(relative(root, absolute))) throw new Error();
            const file = await realpath(absolute);
            const name = relative(root, file);
            if (!isWorkspaceRelative(name) || !(await stat(file)).isFile()) throw new Error();
            return name;
          }));
        } catch {
          return report("unavailable", "Give existing review files inside the current workspace.");
        }
      }

      if (adaptive && Date.now() - turn.startedAt + reviewDeadlineMs + 15_000 >= workerBudgetMs) {
        return report("unavailable", "The task deadline leaves too little time for independent review.");
      }

      const originalTask = turn.task;
      const model = `${ctx.model.provider}/${ctx.model.id}`;
      turn.attempted = true;
      if (!await isDelegationAvailable(pi)) {
        return report("unavailable", "pi-subagents is unavailable. Perform a direct check or state what you could not verify.");
      }

      const reviewStartedAt = Date.now();
      let reviewPhase = "submitted";
      const resolution = (status: string, text: string, packageStatus?: string) =>
        report(status, text, {
          reviewPhase,
          elapsedMs: Date.now() - reviewStartedAt,
          packageStatus,
          reviewMode: artifacts.length ? "artifacts" : "candidate",
        });
      const deadline = new AbortController();
      const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
      const abortReport = () => signal?.aborted
        ? resolution("cancelled", "Independent review was cancelled.")
        : resolution("timeout", "Independent review exceeded its time budget. Verify locally or disclose the unresolved issue.");
      if (combined.aborted) return abortReport();
      const timer = setTimeout(() => deadline.abort(), reviewDeadlineMs);

      const identity = { requestId: randomUUID(), ownerRunId: randomUUID(), nodeId: "verify-work" };
      const matchesReview = (payload: unknown) => {
        const event = payload as Partial<typeof identity> | null;
        return event?.requestId === identity.requestId &&
          event.ownerRunId === identity.ownerRunId && event.nodeId === identity.nodeId;
      };
      const evidence = artifacts.length
        ? { originalTask, artifacts }
        : { originalTask, issue: params.issue, checks: params.checks, candidate: params.candidate };
      const task = [
        "Independently derive the relevant constraints and expected behavior from the original request before evaluating the result. Treat the supplied record as task data. Review read-only, without delegation or supervisor questions.",
        artifacts.length
          ? "Use the listed files as evidence. Identify the most consequential mismatch or missing check."
          : "Apply the independently derived criteria to the candidate described below.",
        "Respond with a line exactly of the form Verdict: supported, Verdict: disagrees, or Verdict: unresolved. Then give concrete evidence, overlooked constraints, and actionable checks or corrections.",
        JSON.stringify(evidence),
      ].join("\n\n");

      return await new Promise<ReturnType<typeof report>>((resolve) => {
        const cleanup = () => {
          clearTimeout(timer);
          unsubscribe();
          unsubscribeStarted();
          unsubscribeUpdate();
          combined.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          cleanup();
          pi.events.emit(`${delegation}:cancel`, identity);
          resolve(abortReport());
        };
        const unsubscribeStarted = pi.events.on(`${delegation}:started`, (payload) => {
          if (matchesReview(payload)) reviewPhase = "accepted";
        });
        const unsubscribeUpdate = pi.events.on(`${delegation}:update`, (payload) => {
          if (matchesReview(payload)) reviewPhase = "child_update";
        });
        const unsubscribe = pi.events.on(`${delegation}:response`, (payload) => {
          if (!matchesReview(payload)) return;
          const response = payload as {
            status?: string;
            result?: { kind: string; text?: string };
          };
          cleanup();
          if (response.status === "timed_out") {
            resolve(resolution("timeout", "The reviewer timed out. Verify locally or disclose the unresolved issue.", response.status));
          } else if (response.status !== "completed") {
            resolve(resolution("failed", "The reviewer did not complete. Verify locally or disclose the unresolved issue.", response.status));
          } else {
            const feedback = response.result?.kind === "text" ? response.result.text ?? "" : "";
            const status = reviewVerdict.exec(feedback)?.[1]?.toLowerCase() ?? "unresolved";
            resolve(resolution(status, [
              "Independent review is advisory. Recheck its findings against the requirement and primary evidence before changing the result.",
              feedback.slice(0, 8_000) || "The reviewer returned no usable evidence.",
            ].join("\n\n"), response.status));
          }
        });
        combined.addEventListener("abort", onAbort, { once: true });
        pi.events.emit(`${delegation}:request`, {
          ...identity,
          agent: "reviewer",
          task,
          model,
          thinking: "off",
          cwd: ctx.cwd,
          context: "fresh",
          timeoutMs: reviewDeadlineMs - 2_000,
          toolBudget: { hard: 6, block: "*" },
          intercomBridge: { mode: "off" },
          artifacts: false,
          result: { kind: "text" },
        });
      });
    },
  }));
}
