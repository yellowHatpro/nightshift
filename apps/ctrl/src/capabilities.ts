import fs from "node:fs";
import path from "node:path";
import { CapabilitySchema, type Capability } from "@nightshift/core";

export class CapabilityRegistry {
  private readonly map = new Map<string, Capability>();

  constructor(private readonly dirPath: string) {
    this.reload();
  }

  reload(): void {
    this.map.clear();
    if (!fs.existsSync(this.dirPath)) return;
    for (const file of fs.readdirSync(this.dirPath).sort()) {
      if (!file.endsWith(".json")) continue;
      const raw = fs.readFileSync(path.join(this.dirPath, file), "utf8");
      const parsed = CapabilitySchema.parse(JSON.parse(raw));
      this.map.set(parsed.id, parsed);
    }
  }

  list(): Capability[] {
    return Array.from(this.map.values());
  }

  get(id: string): Capability | undefined {
    return this.map.get(id);
  }
}
