import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SPRITE_API_SOCK = "/.sprite/api.sock";

const LEASE_NAME = "nightshift";
const LEASE_EXPIRE = "5m";
const HEARTBEAT_MS = 60_000;

let holders = 0;
let heartbeat: NodeJS.Timeout | undefined;

async function taskApi(method: "PUT" | "DELETE", body?: unknown): Promise<void> {
  const args = ["-sf", "--unix-socket", SPRITE_API_SOCK, "-X", method];
  if (body) args.push("-H", "Content-Type: application/json", "-d", JSON.stringify(body));
  args.push(`http://sprite/v1/tasks/${LEASE_NAME}`);
  await execFileAsync("curl", args, { timeout: 10_000 });
}

function renewLease(): void {
  taskApi("PUT", { expire: LEASE_EXPIRE }).catch((err) => {
    console.warn("[nightshift-ctrl] could not renew the Sprite keep-awake lease:", err instanceof Error ? err.message : err);
  });
}

/**
 * Keeps this Sprite awake while at least one job runs, then lets it sleep.
 * One Sprites task lasts for one hour at most, so a long night needs a heartbeat:
 * a short expiry that is renewed each minute. Does nothing off a Sprite.
 */
export async function withSpriteKeepAwake<T>(fn: () => Promise<T>): Promise<T> {
  if (!isRunningOnSprite()) return fn();

  holders += 1;
  if (holders === 1) {
    renewLease();
    heartbeat = setInterval(renewLease, HEARTBEAT_MS);
  }
  try {
    return await fn();
  } finally {
    holders -= 1;
    if (holders === 0) {
      clearInterval(heartbeat);
      // If this fails, the lease expires by itself.
      await taskApi("DELETE").catch(() => undefined);
      // A new job can start while the delete is in progress.
      if (holders > 0) renewLease();
    }
  }
}

export function isRunningOnSprite(): boolean {
  return fs.existsSync(SPRITE_API_SOCK);
}
