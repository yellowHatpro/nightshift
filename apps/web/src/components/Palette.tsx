import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

export interface Command {
  id: string;
  label: string;
  hint?: string;
  icon: ReactNode;
  run: () => void;
}

/** One field that finds a task or runs a command. */
export function Palette({ commands, onClose }: { commands: Command[]; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = commands.filter((c) => words.every((w) => `${c.label} ${c.hint ?? ""}`.toLowerCase().includes(w))).slice(0, 50);
  const active = Math.min(index, found.length - 1);

  useEffect(() => {
    const dialog = ref.current!;
    if (!dialog.open) dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    ref.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const pick = (command?: Command) => {
    if (!command) return;
    onClose();
    command.run();
  };
  const onKey = (e: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step && found.length > 0) {
      e.preventDefault();
      setIndex((active + step + found.length) % found.length);
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      pick(found[active]);
    }
  };

  return (
    <dialog
      ref={ref}
      className="palette"
      aria-label="Search or run"
      onCancel={(e) => (e.preventDefault(), onClose())}
      onMouseDown={(e) => e.target === ref.current && onClose()}
    >
      <input
        autoFocus
        role="combobox"
        aria-expanded="true"
        aria-controls="palette-list"
        aria-activedescendant={found[active] ? `palette-${active}` : undefined}
        aria-label="Search or run"
        placeholder="Find a task or run a command"
        value={query}
        onKeyDown={onKey}
        onChange={(e) => {
          setQuery(e.target.value);
          setIndex(0);
        }}
      />
      <ul id="palette-list" role="listbox" aria-label="Results">
        {found.map((c, i) => (
          <li
            key={c.id}
            id={`palette-${i}`}
            role="option"
            aria-selected={i === active}
            className="item"
            onMouseMove={() => i !== active && setIndex(i)}
            onClick={() => pick(c)}
          >
            {c.icon}
            <span className="item-text">{c.label}</span>
            {c.hint && <small>{c.hint}</small>}
          </li>
        ))}
        {found.length === 0 && <li className="side-empty">Nothing matches.</li>}
      </ul>
    </dialog>
  );
}
