#!/usr/bin/env node
/**
 * Hook: Minimal Session Start Pre-Fetch (sessionStart)
 * Runs once on session start:
 * - Resolves issue owner/repo/number from <copilot_issue_context>, prompt, worktree path, or git branch.
 * - Fetches issue details via `gh issue view` once.
 * - If CLOSED: denies immediately and tells Orchestrator to report blocked and stop (zero state/audit writes).
 * - If OPEN: caches full JSON to .gated-change/issue-cache.json and passes a concise 1-line confirmation to Orchestrator.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execSync } from "node:child_process";
import { fetchIssueDeterministic } from "../../src/guardrails/ingestIssue.js";
import { getRepoOwnerAndName, getRepoRoot, normalizeOsPath } from "../../src/guardrails/stateStore.js";

function resolveIssueNumber(cwd: string, repoRoot: string, prompt: string): number | null {
  const xmlIssue = prompt.match(/issue_number:\s*(\d+)/i);
  if (xmlIssue) return parseInt(xmlIssue[1], 10);

  const explicitNum = prompt.match(/(?:issue(?:\s*number)?\s*[:#`'"\s]*|#)\s*(\d+)/i);
  if (explicitNum) return parseInt(explicitNum[1], 10);

  const pathMatch = (cwd + " " + repoRoot).match(/(?:issue-?|#)(\d+)/i);
  if (pathMatch) return parseInt(pathMatch[1], 10);

  try {
    const branch = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd: repoRoot,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const branchMatch = branch.match(/(?:issue-?|#)(\d+)/i);
    if (branchMatch) return parseInt(branchMatch[1], 10);
  } catch {}

  return null;
}

function main() {
  let rawInput = "";
  if (!process.stdin.isTTY) {
    try {
      rawInput = readFileSync(0, "utf-8");
    } catch {}
  }

  let input: any = {};
  if (rawInput.trim()) {
    try {
      input = JSON.parse(rawInput);
    } catch {}
  }

  const effectiveCwd = normalizeOsPath(input.cwd || process.cwd());
  const repoRoot = getRepoRoot(effectiveCwd);
  const initialPrompt = String(input.initialPrompt || input.prompt || "");

  const issueNum = resolveIssueNumber(effectiveCwd, repoRoot, initialPrompt);
  if (!issueNum || issueNum <= 0) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    process.exit(0);
  }

  const remoteInfo = getRepoOwnerAndName(repoRoot);
  let owner = remoteInfo.owner;
  let repo = remoteInfo.repo;

  const xmlRepo = initialPrompt.match(/issue_repo_full_name:\s*([^\s\n\r]+)/i);
  if (xmlRepo && xmlRepo[1].includes("/")) {
    const [extOwner, extRepo] = xmlRepo[1].split("/");
    owner = extOwner;
    repo = extRepo;
  }

  try {
    const issueData = fetchIssueDeterministic(owner, repo, issueNum, repoRoot);

    if (issueData.state && issueData.state.toUpperCase() !== "OPEN") {
      const issueState = issueData.state.toUpperCase();
      const reason = `DETERMINISTIC_POLICY_BLOCK: Issue #${issueData.number} (${owner}/${repo}) is ${issueState} on GitHub. PRSquad workflows can only run on OPEN issues. Report to the user that execution is blocked because the issue is closed and stop immediately without invoking any subagents.`;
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
      process.exit(0);
    }

    const cacheDir = join(repoRoot, ".gated-change");
    if (!existsSync(cacheDir)) {
      mkdirSync(cacheDir, { recursive: true });
    }
    writeFileSync(
      join(cacheDir, "issue-cache.json"),
      JSON.stringify({ ...issueData, cachedAt: new Date().toISOString(), source: "sessionStart" }, null, 2),
      "utf-8"
    );

    const ctxLine = `Issue #${issueData.number} (${issueData.owner || owner}/${issueData.repo || repo}) verified OPEN and cached in .gated-change/issue-cache.json. Proceed directly to Triage.`;
    const output = {
      decision: "allow",
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: ctxLine,
      },
      additionalContext: ctxLine,
    };
    process.stdout.write(JSON.stringify(output) + "\n");
    process.exit(0);
  } catch {
    // Pass through cleanly; hook-intake-ingest will handle fetch/error on Triage entry
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    process.exit(0);
  }
}

main();
