import { useId, type CSSProperties, type ReactNode } from "react";

/** A slider with its name on the left and its value on the right. It works with the arrow keys. */
export function Slider(props: {
  label: string;
  value: number;
  max: number;
  min?: number;
  step?: number;
  text: string;
  help?: ReactNode;
  onChange: (value: number) => void;
}) {
  const id = useId();
  const { label, value, max, min = 0, step = 1, text, help, onChange } = props;
  const fill = max > min ? (value - min) / (max - min) : 0;
  return (
    <div className="slider">
      <label htmlFor={id}>{label}</label>
      <output htmlFor={id}>{text}</output>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-valuetext={text}
        aria-describedby={help ? `${id}-help` : undefined}
        style={{ "--fill-to": fill } as CSSProperties}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      {help && <small id={`${id}-help`}>{help}</small>}
    </div>
  );
}

/**
 * A slider that stops only at useful values. The right end means "no value".
 * A saved value that is not in the list keeps its own stop.
 */
export function StopSlider<T extends number | string>(props: {
  label: string;
  stops: readonly T[];
  value: T | null;
  none: string;
  format: (value: T) => string;
  help?: ReactNode;
  onChange: (value: T | null) => void;
}) {
  const { label, stops, value, none, format, help, onChange } = props;
  const all = value === null || stops.includes(value) ? stops : [...stops, value].sort((a, b) => (a < b ? -1 : 1));
  const at = value === null ? all.length : all.indexOf(value);
  return (
    <Slider
      label={label}
      value={at}
      max={all.length}
      text={value === null ? none : format(value)}
      help={help}
      onChange={(i) => onChange(all[i] ?? null)}
    />
  );
}

/** A few choices in one line. The user selects one. */
export function Segmented(props: {
  label: string;
  options: ReadonlyArray<{ id: string; label: string; description?: string }>;
  value?: string;
  onChange: (id: string) => void;
}) {
  const name = useId();
  const { label, options, value, onChange } = props;
  const help = options.find((o) => o.id === value)?.description;
  return (
    <div className="choice" role="radiogroup" aria-label={label}>
      <span className="choice-title">{label}</span>
      <div className="segmented">
        {options.map((o) => (
          <label key={o.id}>
            <input type="radio" name={name} checked={o.id === value} onChange={() => onChange(o.id)} />
            <span>{o.label}</span>
          </label>
        ))}
      </div>
      {help && <small aria-live="polite">{help}</small>}
    </div>
  );
}

/** Turns one thing on or off at once. */
export function Switch(props: { label: string; on: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  const { label, on, disabled, onChange } = props;
  return <input type="checkbox" role="switch" className="switch" aria-label={label} title={on ? "On" : "Off"} checked={on} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />;
}

/** Selects the agent that works first on a task. */
export function AgentOptions({ agents, selected }: { agents: ReadonlyArray<{ name: string; enabled: boolean }>; selected?: string }) {
  const names = agents.filter((a) => a.enabled || a.name === selected).map((a) => a.name);
  return (
    <>
      <option value="">Any agent</option>
      {(selected && !names.includes(selected) ? [...names, selected] : names).map((name) => (
        <option key={name} value={name}>
          {name}
        </option>
      ))}
    </>
  );
}
