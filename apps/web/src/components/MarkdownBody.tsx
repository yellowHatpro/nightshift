import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

// Issue text and agent output are untrusted. Render text nodes, never load remote media.
export default memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => href && /^https?:\/\//i.test(href)
            ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
            : <>{children}</>,
          img: ({ src, alt }) => typeof src === "string" && /^https?:\/\//i.test(src)
            ? <a href={src} target="_blank" rel="noopener noreferrer">{alt || "View image"}</a>
            : <>{alt}</>,
          table: ({ children }) => <div className="markdown-table"><table>{children}</table></div>,
        }}
      >{text}</ReactMarkdown>
    </div>
  );
});
