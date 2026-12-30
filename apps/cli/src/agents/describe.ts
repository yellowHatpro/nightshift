import fs from "node:fs";
import path from "node:path";

/** Says what a tool call does, in a few words. Agents use different names for the same tools. */
export function describe(tool: string, input: Record<string, unknown>, folder: string): string {
  const name = tool.toLowerCase();
  const file = () => {
    const given = String(input.file_path ?? input.filePath ?? input.path ?? "");
    const inside = path.relative(fs.realpathSync(folder), path.resolve(fs.realpathSync(folder), given));
    // Do not show the folders of the user on the board.
    return inside.startsWith("..") ? path.basename(inside) : inside || "the folder";
  };
  let text = "";
  if (name === "read" || name === "ls" || name === "list") text = `Reads ${file()}`;
  else if (name === "edit" || name === "write" || name === "patch") text = `Edits ${file()}`;
  else if (name === "glob" || name === "grep" || name === "find") text = `Searches for ${String(input.pattern ?? "")}`;
  else if (name === "bash" || name === "shell") text = `Runs ${String(input.command ?? "").split("\n")[0]}`;
  return text.slice(0, 200);
}
