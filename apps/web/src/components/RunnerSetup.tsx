import { Check, Copy } from "lucide-react";
import { useState } from "react";

function Command({ text }: { text: string }) {
  const [status, setStatus] = useState("Copy");
  return (
    <div className="runner-command">
      <code className="runner-snippet">{text}</code>
      <button type="button" className="button" onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setStatus("Copied");
        } catch {
          setStatus("Copy manually");
        }
      }}>
        {status === "Copied" ? <Check size={13} /> : <Copy size={13} />} {status}
      </button>
    </div>
  );
}

export function RunnerSetup({ slug }: { slug?: string }) {
  return (
    <div className="runner-setup">
      <p>The local runner lets your coding agents edit and test code in a separate Git worktree on your computer. Your checkout stays unchanged.</p>
      <details>
        <summary>First time? Install the Nightshift CLI</summary>
        <p>In the Nightshift source folder, run this once with Node.js 22 or newer. Sign in to at least one agent locally (Claude Code, Codex, OpenCode or Pi).</p>
        <Command text="npm ci && npm run build && npm install -g ./apps/cli" />
      </details>
      <p>Open a terminal in {slug ? <>your trusted clone of <strong>{slug}</strong></> : "a trusted Git repository"} and run</p>
      <Command text={`nightshift login --url ${window.location.origin} && nightshift runner`} />
      <p>Enter your Nightshift password when prompted. Leave the terminal open and your computer awake.</p>
      <small>By default, the runner can use all installed agents. Append <code>--agent codex</code> to use only Codex. Tests run with your permissions.</small>
    </div>
  );
}
