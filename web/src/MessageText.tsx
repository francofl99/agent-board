import type { ReactNode } from "react";

// Matches either a markdown link `[label](https://...)` or a bare `http(s)://...` URL.
const LINK_RE =
  /(\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

function normalizeText(text: string): string {
  return text
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    // Non-http(s) markdown links (e.g. file://) keep only their label.
    .replace(/\[([^\]\n]+)\]\((?!https?:\/\/)[^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function MessageText({
  text,
  onOpenUrl,
}: {
  text: string;
  onOpenUrl?: (url: string) => void;
}) {
  const cleaned = normalizeText(text);
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;

  for (const m of cleaned.matchAll(LINK_RE)) {
    const idx = m.index ?? 0;
    if (idx > lastIndex) {
      nodes.push(cleaned.slice(lastIndex, idx));
    }
    const mdLabel = m[2];
    const mdHref = m[3];
    const href = mdHref ?? m[1];
    const label = mdLabel ?? href;

    nodes.push(
      <a
        key={key++}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="msg-link"
        onClick={(e) => {
          e.stopPropagation();
          if (onOpenUrl) {
            e.preventDefault();
            onOpenUrl(href);
          }
        }}
      >
        {label}
      </a>
    );
    lastIndex = idx + m[0].length;
  }

  if (lastIndex < cleaned.length) {
    nodes.push(cleaned.slice(lastIndex));
  }

  return <>{nodes}</>;
}
