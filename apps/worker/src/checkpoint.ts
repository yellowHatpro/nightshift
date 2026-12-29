import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SPRITE_ENV_BIN = "/.sprite/bin/sprite-env";

export interface CheckpointResult {
  checkpointId: string;
  mode: "sprite" | "local";
  durationMs: number;
  label: string;
}

export class CheckpointManager {
  readonly isSprite: boolean;
  private readonly workspaceRoot: string;
  private readonly snapshotsDir: string;
  private counter = 0;

  constructor(workspaceRoot: string, snapshotsDir: string) {
    this.isSprite = fs.existsSync(SPRITE_ENV_BIN);
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.snapshotsDir = path.resolve(snapshotsDir);
    if (!this.isSprite) {
      fs.mkdirSync(this.snapshotsDir, { recursive: true });
    }
  }

  create(label: string): CheckpointResult {
    const t0 = Date.now();
    const safeLabel = label.slice(0, 80);

    if (this.isSprite) {
      const out = execFileSync(SPRITE_ENV_BIN, ["checkpoints", "create", "--comment", safeLabel], {
        encoding: "utf8",
        timeout: 30_000,
      });
      const match = out.match(/Checkpoint\s+(v\d+)\s+created/i) ?? out.match(/(v\d+)/);
      const checkpointId = match?.[1] ?? `v${Date.now()}`;
      return {
        checkpointId,
        mode: "sprite",
        durationMs: Date.now() - t0,
        label: safeLabel,
      };
    }

    this.counter += 1;
    const suffix = crypto.randomBytes(3).toString("hex");
    const checkpointId = `cp_local_${this.counter}_${suffix}`;
    const targetDir = path.join(this.snapshotsDir, checkpointId);
    fs.mkdirSync(targetDir, { recursive: true });
    if (fs.existsSync(this.workspaceRoot)) {
      fs.cpSync(this.workspaceRoot, targetDir, { recursive: true });
    }
    return {
      checkpointId,
      mode: "local",
      durationMs: Date.now() - t0,
      label: safeLabel,
    };
  }

  restore(checkpointId: string): { restoring: string; mode: "sprite" | "local"; durationMs: number } {
    const t0 = Date.now();
    if (!/^[a-zA-Z0-9_-]+$/.test(checkpointId)) {
      throw new Error(`Invalid checkpoint id: "${checkpointId}"`);
    }

    if (this.isSprite) {
      // Trigger restore slightly after HTTP response flushes so ctrl receives 202 cleanly.
      setTimeout(() => {
        spawn(SPRITE_ENV_BIN, ["checkpoints", "restore", checkpointId], {
          stdio: "ignore",
          detached: true,
        }).unref();
      }, 250);
      return { restoring: checkpointId, mode: "sprite", durationMs: Date.now() - t0 };
    }

    const srcDir = path.join(this.snapshotsDir, checkpointId);
    if (!fs.existsSync(srcDir)) {
      throw new Error(`Local checkpoint not found: ${checkpointId}`);
    }
    fs.rmSync(this.workspaceRoot, { recursive: true, force: true });
    fs.mkdirSync(this.workspaceRoot, { recursive: true });
    fs.cpSync(srcDir, this.workspaceRoot, { recursive: true });
    return { restoring: checkpointId, mode: "local", durationMs: Date.now() - t0 };
  }

  listLocal(): string[] {
    if (this.isSprite || !fs.existsSync(this.snapshotsDir)) return [];
    return fs.readdirSync(this.snapshotsDir).sort();
  }
}
