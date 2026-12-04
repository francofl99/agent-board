import { type MouseEvent, type ReactNode } from "react";

type LinkClick = (e: MouseEvent<HTMLAnchorElement>) => void;

const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
const BULLET = /^\s*(?:[-•*]|\d+[.)])\s+/;

function inline(text: string, onLink?: LinkClick): ReactNode[] {
  return text.split(INLINE).map((part, i) => {
    if (i % 2 === 0) return part;
    if (part.startsWith("`")) return <code key={i}>{part.slice(1, -1)}</code>;
    if (part.startsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
    return (
      <a key={i} href={part} target="_blank" rel="noreferrer" onClick={onLink}>
        {part.replace(/^https?:\/\//, "")}
      </a>
    );
  });
}

// Renders the small subset of markdown the inbox routine writes: paragraphs, "- " lists,
// **bold**, `code` and bare URLs. Anything else stays plain text.
export function RichText({ text, onLink }: { text: string; onLink?: LinkClick }) {
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  let para: string[] = [];
  const flushList = () => {
    if (list.length === 0) return;
    blocks.push(
      <ul key={blocks.length} className="rt-list">
        {list.map((l, i) => (
          <li key={i}>{inline(l, onLink)}</li>
        ))}
      </ul>,
    );
    list = [];
  };
  const flushPara = () => {
    if (para.length === 0) return;
    blocks.push(<p key={blocks.length}>{inline(para.join(" "), onLink)}</p>);
    para = [];
  };
  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      flushList();
      flushPara();
    } else if (BULLET.test(line)) {
      flushPara();
      list.push(line.replace(BULLET, ""));
    } else {
      flushList();
      para.push(line.trim());
    }
  }
  flushList();
  flushPara();
  return <div className="rt">{blocks}</div>;
}
