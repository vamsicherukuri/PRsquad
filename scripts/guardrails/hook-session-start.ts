#!/usr/bin/env node
/**
 * Hook: Session Start Handler (sessionStart)
 * Invoked on session start to resolve issue identity from worktree/branch/prompt,
 * fetch issue details via gh CLI (excluding comments), verify OPEN lifecycle status,
 * cache structured issue JSON, and atomically commit INTAKE_AUTHORIZED state.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fetchIssueDeterministic } from "../../src/guardrails/ingestIssue.js";
import {
  GATED_CHANGE_DIR,
  getRepoRoot,
  loadState,
  normalizeOsPath,
  requireRepoIdentity,
  saveState,
  STATE_FILE,
} from "../../src/guardrails/stateStore.js";
import { StateController } from "../../src/guardrails/stateController.js";
import type { HookInput, WorkflowState } from "../../src/guardrails/types.js";
export async function runSessionStart(input: HookInput = {}): Promise<void> {
  const effectiveCwd = normalizeOsPath(input.cwd || process.cwd());
  const repoRoot = getRepoRoot(effectiveCwd);
  const sessionId = input.sessionId || "";
  const initialPrompt = input.initialPrompt || (input as any).prompt || "";
  const source = input.source || "new";

  // Parse native Copilot App <copilot_issue_context> XML metadata early
  const xmlIssueMatch = initialPrompt.match(/issue_number:\s*(\d+)/i);
  const xmlRepoMatch = initialPrompt.match(/issue_repo_full_name:\s*([^\s\n\r]+)/i);

  // 1. Resolve repo identity fail-closed
  let remoteInfo: { owner: string; repo: string };
  try {
    remoteInfo = requireRepoIdentity(repoRoot);
  } catch (err: any) {
    if (xmlRepoMatch && xmlRepoMatch[1].includes("/")) {
      const [extOwner, extRepo] = xmlRepoMatch[1].split("/");
      remoteInfo = { owner: extOwner, repo: extRepo };
    } else {
      const reason = `FAIL_CLOSED: Git repository identity verification failed: ${err?.message || err}`;
      const output = {
        decision: "deny",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: reason,
        },
        additionalContext: reason,
      };
      process.stdout.write(JSON.stringify(output) + "\n");
      return;
    }
  }

  // 2. Read existing workflow state strictly from THIS worktree (read-only; never inherit parent repo state)
  const localStateFile = join(repoRoot, GATED_CHANGE_DIR, STATE_FILE);
  const hasExistingState = existsSync(localStateFile);
  const state: WorkflowState | undefined = hasExistingState ? loadState(repoRoot) : undefined;

  // 3. Resolve explicitly requested issue BEFORE deciding whether to resume an existing workflow
  let requestedIssueNum: number | null = xmlIssueMatch ? parseInt(xmlIssueMatch[1], 10) : null;
  if (xmlRepoMatch && xmlRepoMatch[1].includes("/")) {
    const [extOwner, extRepo] = xmlRepoMatch[1].split("/");
    remoteInfo.owner = extOwner;
    remoteInfo.repo = extRepo;
  }
  if (!requestedIssueNum) {
    requestedIssueNum = StateController.resolveIssueFromSession(effectiveCwd, initialPrompt, repoRoot, undefined);
  }

  // 4. Check session resume & advanced phase protection ONLY when matching the same issue
  const stateIssueNum = state?.issue?.number || 0;
  const issueMatchesState = !requestedIssueNum || !stateIssueNum || requestedIssueNum === stateIssueNum;
  if (
    state &&
    issueMatchesState &&
    (source === "resume" || (state.phase && StateController.isAdvancedPhase(state.phase)))
  ) {
    if (sessionId && state.sessionId !== sessionId) {
      state.sessionId = sessionId;
      saveState(state, repoRoot);
    }
    const resumeContext = [
      `[PRSQUAD SESSION RESUMED]`,
      `Active Phase: ${state.phase}`,
      `Issue: #${state.issue?.number ?? "N/A"} (${state.issue?.title ?? "Untitled"})`,
      `Active Branch: ${state.activeBranch ?? "N/A"}`,
      `Session ID: ${state.sessionId}`,
      `Pipeline state is preserved and in progress. Do NOT re-run intake triage. Continue executing tasks for phase: ${state.phase}.`,
    ].join("\n");

    const output = {
      decision: "allow",
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: resumeContext,
      },
      additionalContext: resumeContext,
    };
    process.stdout.write(JSON.stringify(output) + "\n");
    return;
  }

  // 5. Final issue number resolution (falls back to existing state only if same-worktree prompt had no explicit issue)
  const issueNum = requestedIssueNum || (stateIssueNum > 0 ? stateIssueNum : null);

  if (!issueNum) {
    const reason = "No explicit issue number detected in prompt. Please provide an issue number (e.g. 'resolve issue #42').";
    StateController.recordIssueValidation(
      repoRoot,
      {
        validation: "ISSUE_UNRESOLVED",
        intake: "BLOCKED",
        reason,
      },
      sessionId
    );

    const unresolvedEnvelope = {
      runId: sessionId,
      validation: "ISSUE_UNRESOLVED",
      intake: "BLOCKED",
      message: reason,
    };
    const additionalContext = JSON.stringify(unresolvedEnvelope, null, 2);

    const output = {
      decision: "allow",
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext,
      },
      additionalContext,
    };
    process.stdout.write(JSON.stringify(output) + "\n");
    return;
  }

  // 5. Fetch issue info deterministically (comments omitted to prevent prompt bloat)
  let issueData;
  try {
    issueData = fetchIssueDeterministic(
      remoteInfo.owner,
      remoteInfo.repo,
      issueNum,
      repoRoot,
      false // Exclude comments
    );
  } catch (err: any) {
    const reason = `INTAKE_FETCH_FAILED: Could not retrieve issue #${issueNum} from repository ${remoteInfo.owner}/${remoteInfo.repo}: ${err?.message || err}`;
    StateController.recordIssueValidation(
      repoRoot,
      {
        validation: "FAIL",
        issue: { owner: remoteInfo.owner, repo: remoteInfo.repo, number: issueNum, state: "UNKNOWN" },
        intake: "BLOCKED",
        reason,
      },
      sessionId
    );

    const failEnvelope = {
      runId: sessionId,
      issue: {
        repository: `${remoteInfo.owner}/${remoteInfo.repo}`,
        number: issueNum,
        state: "UNKNOWN",
      },
      validation: "FAIL",
      intake: "BLOCKED",
      error: reason,
    };
    const additionalContext = JSON.stringify(failEnvelope, null, 2);

    const output = {
      decision: "deny",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext,
      },
      additionalContext,
    };
    process.stdout.write(JSON.stringify(output) + "\n");
    return;
  }

  // 6. Validate issue is OPEN (stop immediately for CLOSED issues without polluting state.json or audit.jsonl)
  if (issueData.state && issueData.state.toUpperCase() !== "OPEN") {
    const issueState = issueData.state.toUpperCase();
    const reason = `DETERMINISTIC_POLICY_BLOCK: Issue #${issueData.number} is ${issueState} on GitHub. PRSquad workflows can only be initiated on OPEN issues. Report to the user that execution is blocked because the issue is closed and stop immediately without invoking any subagents.`;

    const closedEnvelope = {
      runId: sessionId,
      issue: {
        repository: `${issueData.owner}/${issueData.repo}`,
        number: issueData.number,
        state: issueState,
      },
      blocked: true,
      action: "STOP_AND_REPORT_BLOCKED",
      reason,
    };
    const additionalContext = JSON.stringify(closedEnvelope, null, 2);

    const output = {
      decision: "deny",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext,
      },
      additionalContext,
    };
    process.stdout.write(JSON.stringify(output) + "\n");
    return;
  }

  // 7. Save structured snapshot to .gated-change/issue-cache.json
  const cacheDir = join(repoRoot, ".gated-change");
  if (!existsSync(cacheDir)) {
    mkdirSync(cacheDir, { recursive: true });
  }
  const cacheFile = join(cacheDir, "issue-cache.json");
  const cacheContent = {
    ...issueData,
    cachedAt: new Date().toISOString(),
    source: "sessionStart",
  };
  writeFileSync(cacheFile, JSON.stringify(cacheContent, null, 2), "utf-8");

  // 8. Explicitly record validation in Workflow State via StateController
  StateController.recordIssueValidation(
    repoRoot,
    {
      validation: "PASS",
      issue: issueData,
      intake: "READY",
      issueSnapshot: "issue-cache.json",
      nextStage: "INTAKE",
    },
    sessionId
  );

  // 9. Inject compact JSON envelope as deterministic handoff context
  const handoffEnvelope = {
    runId: sessionId,
    issue: {
      repository: `${issueData.owner}/${issueData.repo}`,
      number: issueData.number,
      state: "OPEN",
    },
    validation: "PASS",
    intake: "READY",
    issueSnapshot: "issue-cache.json",
    nextStage: "INTAKE",
  };
  const additionalContext = JSON.stringify(handoffEnvelope, null, 2);

  const output = {
    decision: "allow",
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext,
    },
    additionalContext,
  };

  process.stdout.write(JSON.stringify(output) + "\n");
}

async function main() {
  let rawInput = "";
  if (!process.stdin.isTTY) {
    try {
      rawInput = readFileSync(0, "utf-8");
    } catch {
      // No stdin provided
    }
  }

  let input: HookInput = {};
  if (rawInput.trim()) {
    try {
      input = JSON.parse(rawInput);
    } catch {}
  }

  await runSessionStart(input);
}

main().catch((err: any) => {
  const errMsg = err?.message || String(err);
  process.stderr.write(`[sessionStart error] ${errMsg}\n`);
  process.stdout.write(
    JSON.stringify({
      decision: "deny",
      permissionDecision: "deny",
      permissionDecisionReason: `SESSION_START_FAILURE: ${errMsg}`,
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: `SESSION_START_FAILURE: ${errMsg}`,
      },
      additionalContext: `SESSION_START_FAILURE: ${errMsg}`,
    }) + "\n"
  );
  process.exit(0);
});
