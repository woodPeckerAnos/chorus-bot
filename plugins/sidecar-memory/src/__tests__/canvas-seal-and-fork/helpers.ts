import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AutonomousMemoryPlanSchema,
  type AutonomousMemoryPlan,
  type MemorySidecar,
} from "../../index.js";

const temporaryDirectories: string[] = [];
const sidecars: MemorySidecar[] = [];

export function temporaryDatabasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "chorus-canvas-fork-test-"));
  temporaryDirectories.push(directory);
  return join(directory, "canvas-fork.sqlite");
}

export function track(sidecar: MemorySidecar): MemorySidecar {
  sidecars.push(sidecar);
  return sidecar;
}

export function emptyPlan(overrides: Partial<AutonomousMemoryPlan> = {}): AutonomousMemoryPlan {
  return AutonomousMemoryPlanSchema.parse(overrides);
}

export function cleanupCanvasTestResources(): void {
  for (const sidecar of sidecars.splice(0)) sidecar.dispose();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}
