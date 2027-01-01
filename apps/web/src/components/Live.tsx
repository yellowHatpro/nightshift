import { CornerDownLeft } from "lucide-react";
import { useLayoutEffect, useRef, type FormEvent } from "react";
import { api, type BoardCard, type JobDetail } from "../api";
import { clock, SourceMark, Spinner, tokens, useAction } from "../ui";

const SHOWN = 80;

/** What the agent does and says now, and a field to answer it. The list grows while the agent works. */
export function Live({ card, detail }: { card: BoardCard; detail: JobDetail }) {
  const { busy, error, run } = useAction();
  const list = useRef<HTMLOListElement>(null);
  /** False when the user reads an earlier line, so that the list does not move. */
  const atEnd = useRef(true);
  const events = detail.events.slice(-SHOWN);
  const { live } = detail;
  const agent = live?.agent ?? card.agent;

  useLayoutEffect(() => {
    if (atEnd.current) list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [events.at(-1)?.id]);

  const send = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const text = String(new FormData(form).get("text"));
    atEnd.current = true;
    if (await run(() => api.messageJob(card.id, text))) form.reset();
  };

  return (
    <section className="live">
      <header>
        {agent && <SourceMark name={agent} />}
        <h2>{agent ?? "Live"}</h2>
        {live && live.tokens > 0 && <span>{tokens(live.tokens)} tokens in this run</span>}
        <span className="push">{card.paused ? "Paused" : live ? <><Spinner /> Live</> : "Starts soon"}</span>
      </header>
      <ol
        ref={list}
        tabIndex={0}
        aria-label="What the agent does"
        onScroll={({ currentTarget: el }) => (atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24)}
      >
        {events.map((e, i) => (
          <li key={e.id ?? i} className={e.type === "agent.says" ? "live-says" : e.type === "user.message" ? "live-you" : e.type === "agent.activity" ? undefined : `live-note ${e.level}`}>
            <time>{clock(e.createdAt)}</time>
            <span>{e.message}</span>
          </li>
        ))}
      </ol>
      {!(card.parts && card.parts.length > 0) && (
        <form onSubmit={send}>
          <input name="text" required minLength={2} maxLength={2000} autoComplete="off" aria-label="Message to the agent" placeholder={card.paused ? "Tell the agent something, and continue" : "Tell the agent something"} title="The agent saves its work, then continues with your message." />
          <button type="submit" className="icon-button" aria-label="Send" title="Send" disabled={busy}>
            <CornerDownLeft size={15} />
          </button>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
