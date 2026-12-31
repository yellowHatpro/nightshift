import { lazy, Suspense } from "react";

const MarkdownBody = lazy(() => import("./MarkdownBody"));

export function Markdown({ text }: { text: string }) {
  return (
    <Suspense fallback={<p className="prose">{text}</p>}>
      <MarkdownBody text={text} />
    </Suspense>
  );
}
