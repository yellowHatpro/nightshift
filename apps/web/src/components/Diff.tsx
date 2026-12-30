import { ChevronRight } from "lucide-react";
import type { ChangeSet } from "../api";

export function LineCount({ files }: { files: ChangeSet["files"] }) {
  const sum = (key: "added" | "removed") => files.reduce((n, f) => n + f[key], 0);
  return (
    <span className="count-lines">
      <span className="good">+{sum("added")}</span> <span className="bad">−{sum("removed")}</span>
    </span>
  );
}

/** Splits a Git diff into one part for each file, in the order of `git diff --numstat`. */
const byFile = (diff: string) => diff.split(/^(?=diff --git )/m).filter((part) => part.startsWith("diff --git "));

const lineClass = (line: string) =>
  line.startsWith("+") ? "good" : line.startsWith("-") ? "bad" : line.startsWith("@@") ? "place" : undefined;

/** The changed files of a task. Each file opens to show its lines. */
export function Diff({ changes, diff }: { changes: ChangeSet; diff: string }) {
  const parts = byFile(diff);
  return (
    <>
      {changes.files.map((file, i) => {
        const lines = (parts[i] ?? "").split("\n");
        const start = lines.findIndex((l) => l.startsWith("@@"));
        return (
          <details key={file.path} className="line" open={changes.files.length === 1}>
            <summary>
              <ChevronRight size={12} className="chevron" />
              <span className="item-text">{file.path}</span>
              <LineCount files={[file]} />
            </summary>
            <pre className="diff">
              {start < 0
                ? "The lines of this file are not shown here. Open the branch to see them."
                : lines.slice(start).map((line, n) => (
                    <span key={n} className={lineClass(line)}>
                      {line || " "}
                    </span>
                  ))}
            </pre>
          </details>
        );
      })}
    </>
  );
}
