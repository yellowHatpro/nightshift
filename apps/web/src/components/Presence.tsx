import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";

const Closing = createContext(false);
/** A little more than the exit time of a dialog in styles.css. */
const EXIT_MS = 220;

/** Keeps a dialog on the page until its exit is complete. Without children, the dialog closes. */
export function Presence({ children }: { children: ReactNode }) {
  const shown = Boolean(children);
  const last = useRef<ReactNode>(null);
  const [gone, setGone] = useState(true);

  useEffect(() => {
    if (shown) last.current = children;
  });
  useEffect(() => {
    if (shown) return setGone(false);
    const timer = setTimeout(() => setGone(true), EXIT_MS);
    return () => clearTimeout(timer);
  }, [shown]);

  return <Closing.Provider value={!shown}>{shown ? children : gone ? null : last.current}</Closing.Provider>;
}

/** Opens a modal dialog. When its Presence closes, the dialog closes first and then leaves the page. */
export function useModal(ref: RefObject<HTMLDialogElement | null>) {
  const closing = useContext(Closing);
  useEffect(() => {
    const dialog = ref.current!;
    if (closing) dialog.close();
    else if (!dialog.open) dialog.showModal();
  }, [ref, closing]);
  useEffect(() => {
    const dialog = ref.current!;
    return () => dialog.close();
  }, [ref]);
}
