import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";

// Self-host the official variable webfont without redistributing it in the repository.
const font = new URL("./public/satoshi-variable.woff2", import.meta.url);
const source = "https://cdn.fontshare.com/wf/NWBQYJIM7GCZ5XWD7D26ARB3VDY55ZRT/K63EV2KZIGKLE7RANQ2U42S6SVHU5RJ7/X6XYTKIVDUW7GZTZPZNN4EUM5KH54KHF.woff2";
const expected = "e739aff9b4d02c264341d6d4872edcda28e79373aeda936f659566a1cd3eb47f";
const cached = existsSync(font);
const response = cached ? null : await fetch(source, { signal: AbortSignal.timeout(10000) }).catch(() => null);
if (cached || response?.ok) {
  const data = cached ? await readFile(font) : Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(data).digest("hex") !== expected) throw new Error("Unexpected Satoshi font file");
  if (!cached) await writeFile(font, data);
} else {
  console.warn("Satoshi unavailable. Headings will fall back to Geist until the next online build.");
}
