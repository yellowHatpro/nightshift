import { useEffect, useState, type FormEvent } from "react";
import { api } from "../api";
import { useAction } from "../ui";

/** The rules that each agent gets with each task: for all projects, or for the open project. */
export function Rules({ project }: { project?: { key: string; label: string } }) {
  const [scope, setScope] = useState("");
  const [saved, setSaved] = useState<string>();
  const [text, setText] = useState("");
  const [hidden, setHidden] = useState(false);
  const { busy, error, run } = useAction();
  const key = project && scope === project.key ? scope : "";

  useEffect(() => {
    let active = true;
    setSaved(undefined);
    void run(async () => {
      const res = await api.rules(key);
      if (!active) return;
      setSaved(res.rules);
      setText(res.rules);
      setHidden(res.hidden);
    });
    return () => { active = false; };
  }, [key]);

  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const { rules } = await api.saveRules(key, text);
      setSaved(rules);
      setText(rules);
      setHidden(false);
    });
  };

  return (
    <section className="agent">
      <header>
        <h2>Rules</h2>
        {project && (
          <div className="views push" role="group" aria-label="Rules for">
            <button type="button" aria-pressed={!key} onClick={() => setScope("")}>All projects</button>
            <button type="button" aria-pressed={Boolean(key)} onClick={() => setScope(project.key)}>{project.label}</button>
          </div>
        )}
      </header>
      <p className="muted">Each agent gets these rules with each task. Write one rule in each line.</p>
      {hidden ? <p className="muted">Enter your password to see and change the rules.</p> : (
        <form className="rules-form" onSubmit={save}>
          <textarea rows={4} maxLength={4000} aria-label="Rules" value={text} disabled={saved === undefined}
            placeholder={"Use pnpm, not npm\nAdd a test for each bug\nDo not change the migrations folder"} onChange={(e) => setText(e.target.value)} />
          <button type="submit" className="button button-primary" disabled={busy || saved === undefined || text.trim() === saved}>Save rules</button>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
