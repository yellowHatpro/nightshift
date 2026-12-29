import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SPRITE_API_SOCK = "/.sprite/api.sock";

/**
 * Holds a Fly.io Sprites Task lease via /.sprite/api.sock so `nightshift-ctrl`
 * stays awake for the duration of an autonomous Job DAG, then releases it so
 * compute automatically drops to zero when idle. Safe no-op off a Sprite.
 */
export async function withSpriteKeepAwake<T>(
  taskName: string,
  fn: () => Promise<T>,
  expire = "30m",
): Promise<T> {
  if (!fs.existsSync(SPRITE_API_SOCK)) {
    return fn();
  }

  const safeName = taskName.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 60);
  try {
    await execFileAsync(
      "curl",
      [
        "-s",
        "--unix-socket",
        SPRITE_API_SOCK,
        "-X",
        "POST",
        "-H",
        "Content-Type: application/json",
        "-d",
        JSON.stringify({ name: safeName, expire }),
        "http://sprite/v1/tasks",
      ],
      { timeout: 10_000 },
    );
  } catch {
    // Non-fatal: continue executing even if task registration fails.
  }

  try {
    return await fn();
  } finally {
    try {
      await execFileAsync(
        "curl",
        ["-s", "--unix-socket", SPRITE_API_SOCK, "-X", "DELETE", `http://sprite/v1/tasks/${safeName}`],
        { timeout: 10_000 },
      );
    } catch {
      // Ignore cleanup failure; lease expires automatically.
    }
  }
}

export function isRunningOnSprite(): boolean {
  return fs.existsSync(SPRITE_API_SOCK);
}
