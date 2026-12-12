/**
 * session-goal.ts — reduced per-session goal statement (ruling 453).
 *
 * Stored under `<stateRoot>/goals/<sessionId>.json`. Not the full goal engine
 * from docs/06; just enough for hz.goal.updated honesty.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { withEffectR170BunMutationFenceSync } from "./effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "./effect-kernel-mutation-route";
import { stateRoot } from "./paths";

export type SessionGoalStatus = "active" | "achieved" | "abandoned" | "blocked";

export type SessionGoal = {
  goalId: string;
  statement: string;
  status: SessionGoalStatus;
  revision: number;
  updatedAt: string;
};

function goalsDir(workspace: string): string {
  return path.join(stateRoot(workspace), "goals");
}

/** Absolute path of the per-session goal JSON (under-admission target). */
export function sessionGoalPath(workspace: string, sessionId: string): string {
  return path.join(goalsDir(workspace), `${sessionId}.json`);
}

function goalPath(workspace: string, sessionId: string): string {
  return sessionGoalPath(workspace, sessionId);
}

export function readSessionGoal(workspace: string, sessionId: string): SessionGoal | undefined {
  try {
    const raw = JSON.parse(readFileSync(goalPath(workspace, sessionId), "utf8")) as SessionGoal;
    if (typeof raw.statement !== "string" || typeof raw.goalId !== "string") return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

export function writeSessionGoal(
  workspace: string,
  sessionId: string,
  statement: string,
  status: SessionGoalStatus = "active",
): SessionGoal {
  // Ruling 1185: under EffectHost-on refuse ambient Bun session-goal write (OwnerLog route OPEN).
  if (effectHostKernelMode(process.env) !== "off") {
    throw new Error(
      "[effect-host-kernel] writeSessionGoal refused: ambient Bun write blocked under EffectHost",
    );
  }
  const trimmed = statement.replace(/\s+/g, " ").trim().slice(0, 500);
  if (trimmed === "") throw new Error("goal statement is required");
  const prev = readSessionGoal(workspace, sessionId);
  const next: SessionGoal = {
    goalId: prev?.goalId ?? `goal_${sessionId.slice(0, 8)}`,
    statement: trimmed,
    status,
    revision: (prev?.revision ?? 0) + 1,
    updatedAt: new Date().toISOString(),
  };
  // P0-3/1040: Bun R170 fence around session goal persist (EffectHost off only).
  withEffectR170BunMutationFenceSync(workspace, () => {
    mkdirSync(goalsDir(workspace), { recursive: true });
    writeFileSync(goalPath(workspace, sessionId), JSON.stringify(next) + "\n", { mode: 0o600 });
  });
  return next;
}
