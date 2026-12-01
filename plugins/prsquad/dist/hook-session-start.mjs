#!/usr/bin/env node

// scripts/guardrails/hook-session-start.ts
import { existsSync as existsSync3, mkdirSync as mkdirSync2, readFileSync as readFileSync3, writeFileSync as writeFileSync2 } from "node:fs";
import { join as join3 } from "node:path";
import { execSync as execSync3 } from "node:child_process";

// src/guardrails/ingestIssue.ts
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
function fetchIssueDeterministic(owner, repo, issueNumber, rootDir = process.cwd()) {
  const cacheFile = join(rootDir, ".gated-change", "issue-cache.json");
  if (existsSync(cacheFile)) {
    try {
      const rawCache = readFileSync(cacheFile, "utf-8");
      const parsed = JSON.parse(rawCache);
      if (parsed.number === issueNumber || parsed.id === issueNumber) {
        return {
          owner: parsed.owner || owner,
          repo: parsed.repo || repo,
          number: parsed.number ?? parsed.id ?? issueNumber,
          title: parsed.title ?? "",
          body: parsed.body ?? "",
          author: parsed.author ?? "cached-author",
          labels: parsed.labels ?? [],
          comments: (parsed.comments ?? []).map((c) => ({
            author: c.author ?? "commenter",
            body: typeof c === "string" ? c : c.body ?? "",
            createdAt: c.createdAt ?? (/* @__PURE__ */ new Date()).toISOString()
          })),
          state: (parsed.state ?? "OPEN").toUpperCase()
        };
      }
    } catch {
    }
  }
  try {
    let stdout = "";
    if (owner && repo) {
      try {
        const cmd = `gh issue view ${issueNumber} --repo ${owner}/${repo} --json number,title,body,comments,labels,author,state`;
        stdout = execSync(cmd, {
          cwd: rootDir,
          encoding: "utf-8",
          timeout: 1e4,
          stdio: ["ignore", "pipe", "ignore"]
        });
      } catch {
      }
    }
    if (!stdout.trim()) {
      const fallbackCmd = `gh issue view ${issueNumber} --json number,title,body,comments,labels,author,state`;
      stdout = execSync(fallbackCmd, {
        cwd: rootDir,
        encoding: "utf-8",
        timeout: 1e4,
        stdio: ["ignore", "pipe", "ignore"]
      });
    }
    const parsed = JSON.parse(stdout);
    return {
      owner,
      repo,
      number: parsed.number ?? issueNumber,
      title: parsed.title ?? "",
      body: parsed.body ?? "",
      author: parsed.author?.login ?? "unknown",
      labels: (parsed.labels ?? []).map((l) => l.name ?? l),
      comments: (parsed.comments ?? []).filter((c) => {
        const body = c.body || "";
        if (body.includes("<!-- gated-change:workflow-dashboard -->")) return false;
        if (body.includes("Gated Change Workflow Dashboard")) return false;
        if (c.author?.login?.includes("[bot]")) return false;
        return true;
      }).map((c) => ({
        author: c.author?.login ?? "unknown",
        body: c.body ?? "",
        createdAt: c.createdAt ?? ""
      })),
      state: (parsed.state ?? "OPEN").toUpperCase()
    };
  } catch {
    const allowFixtures = process.env.NODE_ENV === "test" || process.env.PRSQUAD_ALLOW_FIXTURES === "true" || process.env.PRSQUAD_ALLOW_FIXTURES === "1";
    if (allowFixtures) {
      const candidates = [
        join(rootDir, "examples", `sample-issue-${issueNumber}.json`),
        join(rootDir, "examples", "sample-issue-ready.json"),
        join(rootDir, "examples", "sample-issue-vague.json")
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          try {
            const raw = readFileSync(candidate, "utf-8");
            const parsed = JSON.parse(raw);
            if (parsed.id === issueNumber || parsed.number === issueNumber || candidate.endsWith("-ready.json")) {
              return {
                owner: owner || "local",
                repo: repo || "sample-repo",
                number: parsed.id ?? parsed.number ?? issueNumber,
                title: parsed.title ?? "",
                body: parsed.body ?? "",
                author: "fixture-author",
                labels: parsed.labels ?? [],
                comments: (parsed.comments ?? []).map((c) => ({
                  author: c.author ?? "commenter",
                  body: c.body ?? (typeof c === "string" ? c : ""),
                  createdAt: (/* @__PURE__ */ new Date()).toISOString()
                })),
                state: (parsed.state ?? "OPEN").toUpperCase()
              };
            }
          } catch {
          }
        }
      }
    }
    throw new Error(
      `Could not fetch issue #${issueNumber} from GitHub CLI ('gh'). Native issue ingestion failed and mock fixtures are disabled in production.`
    );
  }
}

// src/guardrails/stateStore.ts
import { existsSync as existsSync2, mkdirSync, readFileSync as readFileSync2, writeFileSync, appendFileSync, realpathSync, symlinkSync, copyFileSync } from "node:fs";
import { resolve, relative, join as join2, isAbsolute, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync as execSync2 } from "node:child_process";
var __filename = fileURLToPath(import.meta.url);
var __dirname = dirname(__filename);
var cachedRepoRoot = null;
function normalizeOsPath(inputPath) {
  if (!inputPath) return inputPath;
  if (inputPath.startsWith("\\\\?\\UNC\\")) {
    return "\\\\" + inputPath.slice(8);
  }
  if (inputPath.startsWith("\\\\?\\")) {
    return inputPath.slice(4);
  }
  return inputPath;
}
function getRepoRoot(preferredDir) {
  let startDir = normalizeOsPath(preferredDir || process.cwd());
  try {
    if (existsSync2(startDir)) {
      startDir = normalizeOsPath(realpathSync.native(startDir));
    }
  } catch {
  }
  try {
    const stdout = execSync2("git rev-parse --show-toplevel", {
      cwd: startDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"]
    });
    return normalizeOsPath(stdout.trim()).replace(/\\/g, "/");
  } catch {
    if (cachedRepoRoot && !preferredDir) return cachedRepoRoot;
    const fallback = startDir.replace(/\\/g, "/");
    if (!preferredDir) cachedRepoRoot = fallback;
    return fallback;
  }
}
function getRepoOwnerAndName(rootDir = getRepoRoot()) {
  const safeRootDir = normalizeOsPath(rootDir);
  try {
    const remoteUrl = execSync2("git remote get-url origin", {
      cwd: safeRootDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    const match = remoteUrl.match(/[:/]([^/:]+)\/([^/:]+?)(?:\.git)?$/);
    if (match) {
      return { owner: match[1], repo: match[2] };
    }
  } catch {
  }
  return { owner: "", repo: "" };
}

// scripts/guardrails/hook-session-start.ts
function resolveIssueNumber(cwd, repoRoot, prompt) {
  const xmlIssue = prompt.match(/issue_number:\s*(\d+)/i);
  if (xmlIssue) return parseInt(xmlIssue[1], 10);
  const explicitNum = prompt.match(/(?:issue(?:\s*number)?\s*[:#`'"\s]*|#)\s*(\d+)/i);
  if (explicitNum) return parseInt(explicitNum[1], 10);
  const pathMatch = (cwd + " " + repoRoot).match(/(?:issue-?|#)(\d+)/i);
  if (pathMatch) return parseInt(pathMatch[1], 10);
  try {
    const branch = execSync3("git rev-parse --abbrev-ref HEAD", {
      cwd: repoRoot,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    const branchMatch = branch.match(/(?:issue-?|#)(\d+)/i);
    if (branchMatch) return parseInt(branchMatch[1], 10);
  } catch {
  }
  return null;
}
function main() {
  let rawInput = "";
  if (!process.stdin.isTTY) {
    try {
      rawInput = readFileSync3(0, "utf-8");
    } catch {
    }
  }
  let input = {};
  if (rawInput.trim()) {
    try {
      input = JSON.parse(rawInput);
    } catch {
    }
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
      const output2 = {
        decision: "deny",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: reason
        },
        additionalContext: reason
      };
      process.stdout.write(JSON.stringify(output2) + "\n");
      process.exit(0);
    }
    const cacheDir = join3(repoRoot, ".gated-change");
    if (!existsSync3(cacheDir)) {
      mkdirSync2(cacheDir, { recursive: true });
    }
    writeFileSync2(
      join3(cacheDir, "issue-cache.json"),
      JSON.stringify({ ...issueData, cachedAt: (/* @__PURE__ */ new Date()).toISOString(), source: "sessionStart" }, null, 2),
      "utf-8"
    );
    const ctxLine = `Issue #${issueData.number} (${issueData.owner || owner}/${issueData.repo || repo}) verified OPEN and cached in .gated-change/issue-cache.json. Proceed directly to Triage.`;
    const output = {
      decision: "allow",
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: ctxLine
      },
      additionalContext: ctxLine
    };
    process.stdout.write(JSON.stringify(output) + "\n");
    process.exit(0);
  } catch {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    process.exit(0);
  }
}
main();
