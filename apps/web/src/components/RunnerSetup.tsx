import { Check, Copy, Laptop, X } from "lucide-react";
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

const INSTALL = `curl -fsSL ${window.location.origin}/install | sh`;

/** Shows the install command on the board while no computer is connected. */
export function InstallBanner() {
  const [hidden, setHidden] = useState(() => localStorage.getItem("nightshift-install-hidden") === "1");
  if (hidden) return null;
  return (
    <section className="install-banner" aria-label="Connect your computer">
      <Laptop size={18} />
      <div>
        <strong>Connect your computer</strong>
        <p>Paste this in Terminal.</p>
      </div>
      <Command text={INSTALL} />
      <button type="button" className="icon-button" aria-label="Hide" title="Hide. The Agents page keeps this command." onClick={() => {
        localStorage.setItem("nightshift-install-hidden", "1");
        setHidden(true);
      }}>
        <X size={15} />
      </button>
    </section>
  );
}

export function RunnerSetup({ slug }: { slug?: string }) {
  return (
    <div className="runner-setup">
      <ol>
        <li>
          <p>Paste this in Terminal once. It asks for your Nightshift password.</p>
          <Command text={INSTALL} />
        </li>
        <li>
          <p>In the folder of {slug ? <strong>{slug}</strong> : "your project"}, start the runner.</p>
          <Command text="nightshift runner" />
        </li>
      </ol>
      <ul>
        <li>Keep the window open and the computer awake.</li>
        <li>Your files stay unchanged. Agents work in a copy.</li>
        <li>It needs Node.js 22 and an agent: Claude Code, Codex, OpenCode, or Pi.</li>
      </ul>
    </div>
  );
}
