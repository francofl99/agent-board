import { type MouseEvent, type ReactNode } from "react";

type LinkClick = (e: MouseEvent<HTMLAnchorElement>) => void;

const BULLET = /^\s*(?:[-•*]|\d+[.)])\s+/;
const CODE_URL_RE = /^https?:\/\/[A-Za-z0-9][^\s<>"'`]*$/i;
const HTTP_URL_RE = /^https?:\/\/[A-Za-z0-9]\S*$/i;
const SCHEME_RE = /^(?:https?|file):\/\//i;
const HTTP_SCHEME_RE = /^https?:\/\//i;
const ESC_CHARS = "\\`*_~|[]()#+-.!>";

function matchCode(s: string, pos: number): { end: number; code: string } | null {
  if (s[pos] !== "`") return null;
  const end = s.indexOf("`", pos + 1);
  if (end < 0) return null;
  const code = s.slice(pos + 1, end);
  if (!code || code.includes("\n")) return null;
  return { end: end + 1, code };
}

function matchLink(s: string, pos: number): { end: number; label: string; href: string } | null {
  if (s[pos] !== "[") return null;
  let i = pos + 1;
  let depth = 1;
  while (i < s.length && depth > 0) {
    const ch = s[i];
    if (ch === "\n") return null;
    if (ch === "\\" && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const ce = s.indexOf("`", i + 1);
      if (ce > i && !s.slice(i + 1, ce).includes("\n")) {
        i = ce + 1;
        continue;
      }
    }
    if (ch === "[") depth++;
    else if (ch === "]") depth--;
    i++;
  }
  if (depth !== 0 || s[i] !== "(") return null;
  const label = s.slice(pos + 1, i - 1);
  if (!label) return null;
  const uStart = i + 1;
  let uEnd = -1;
  let href = "";
  if (s[uStart] === "<") {
    const gt = s.indexOf(">", uStart + 1);
    if (gt > uStart + 1 && s[gt + 1] === ")") {
      href = s.slice(uStart + 1, gt).trim();
      uEnd = gt + 2;
    }
  } else {
    let j = uStart;
    let pDepth = 0;
    while (j < s.length) {
      const ch = s[j];
      if (/\s/.test(ch) || ch === "<" || ch === ">") return null;
      if (ch === "(") {
        pDepth++;
        j++;
        continue;
      }
      if (ch === ")") {
        if (pDepth === 0) {
          uEnd = j + 1;
          break;
        }
        pDepth--;
        j++;
        continue;
      }
      j++;
    }
    if (uEnd > 0) href = s.slice(uStart, uEnd - 1);
  }
  if (uEnd < 0 || !SCHEME_RE.test(href)) return null;
  return { end: uEnd, label, href };
}

function matchAutolink(s: string, pos: number): { end: number; href: string; label: string } | null {
  if (s[pos] !== "<") return null;
  const gt = s.indexOf(">", pos + 1);
  if (gt < 0) return null;
  const inner = s.slice(pos + 1, gt);
  if (!inner || /[\n<>]/.test(inner)) return null;
  const bar = inner.indexOf("|");
  const href = bar >= 0 ? inner.slice(0, bar) : inner;
  const label = bar >= 0 ? inner.slice(bar + 1) : "";
  if (!CODE_URL_RE.test(href)) return null;
  return { end: gt + 1, href, label };
}

function matchBareUrl(s: string, pos: number): { end: number; url: string } | null {
  if (pos > 0 && /[A-Za-z0-9]/.test(s[pos - 1])) return null;
  if (!HTTP_SCHEME_RE.test(s.slice(pos))) return null;
  let j = pos;
  let pDepth = 0;
  while (j < s.length) {
    const ch = s[j];
    if (/\s/.test(ch) || ch === "<" || ch === ">" || ch === '"' || ch === "'") break;
    if (ch === "(") {
      pDepth++;
      j++;
      continue;
    }
    if (ch === ")") {
      if (pDepth === 0) break;
      pDepth--;
      j++;
      continue;
    }
    j++;
  }
  let url = s.slice(pos, j);
  while (url.length && /[.,;:!?'")\]}]/.test(url[url.length - 1])) {
    if (url[url.length - 1] === ")") {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes <= opens) break;
    }
    url = url.slice(0, -1);
  }
  if (!HTTP_URL_RE.test(url)) return null;
  return { end: pos + url.length, url };
}

function findClose(s: string, from: number, delim: string): number {
  const dlen = delim.length;
  for (let i = from; i <= s.length - dlen; i++) {
    const ch = s[i];
    if (ch === "\n") return -1;
    if (ch === "\\" && i + 1 < s.length) {
      i++;
      continue;
    }
    if (ch === "`") {
      const cm = matchCode(s, i);
      if (cm) {
        i = cm.end - 1;
        continue;
      }
    }
    if (ch === "[") {
      const lm = matchLink(s, i);
      if (lm) {
        i = lm.end - 1;
        continue;
      }
    }
    if (s.startsWith(delim, i)) {
      if (delim === "**" && s.startsWith("***", i) && !/\s/.test(s[i - 1])) continue;
      if (dlen === 1 && delim === "*" && (s[i + 1] === "*" || /\s/.test(s[i - 1]))) continue;
      if (i > from) return i;
    }
  }
  return -1;
}

function inline(text: string, onLink?: LinkClick, inLink = false): ReactNode[] {
  const nodes: ReactNode[] = [];
  let buf = "";
  let key = 0;
  const flushBuf = () => {
    if (buf) {
      nodes.push(buf);
      buf = "";
    }
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length && ESC_CHARS.includes(text[i + 1])) {
      buf += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === "`") {
      const cm = matchCode(text, i);
      if (cm) {
        flushBuf();
        const trimmed = cm.code.trim();
        if (!inLink && CODE_URL_RE.test(trimmed)) {
          nodes.push(
            <a key={key++} className="rt-codelink" href={trimmed} target="_blank" rel="noreferrer" onClick={onLink}>
              <code>{cm.code}</code>
            </a>,
          );
        } else {
          nodes.push(<code key={key++}>{cm.code}</code>);
        }
        i = cm.end;
        continue;
      }
    }
    if (ch === "[") {
      const lm = matchLink(text, i);
      if (lm) {
        flushBuf();
        const labelNodes = inline(lm.label, onLink, true);
        if (HTTP_SCHEME_RE.test(lm.href)) {
          if (inLink) {
            nodes.push(...labelNodes);
          } else {
            nodes.push(
              <a key={key++} href={lm.href} target="_blank" rel="noreferrer" onClick={onLink}>
                {labelNodes}
              </a>,
            );
          }
        } else {
          nodes.push(
            <code key={key++} title={lm.href.replace(/^file:\/\//i, "")}>
              {labelNodes}
            </code>,
          );
        }
        i = lm.end;
        continue;
      }
    }
    if (ch === "<") {
      const am = matchAutolink(text, i);
      if (am) {
        flushBuf();
        const display = am.label || am.href.replace(HTTP_SCHEME_RE, "");
        if (inLink) {
          buf += display;
        } else {
          nodes.push(
            <a key={key++} href={am.href} target="_blank" rel="noreferrer" onClick={onLink}>
              {display}
            </a>,
          );
        }
        i = am.end;
        continue;
      }
    }
    if (ch === "*" && text.startsWith("***", i) && text[i + 3] !== "*") {
      const end = findClose(text, i + 3, "***");
      if (end > i + 3) {
        flushBuf();
        nodes.push(
          <strong key={key++}>
            <em>{inline(text.slice(i + 3, end), onLink, inLink)}</em>
          </strong>,
        );
        i = end + 3;
        continue;
      }
    }
    if (ch === "*" && text.startsWith("**", i)) {
      const end = findClose(text, i + 2, "**");
      if (end > i + 2) {
        flushBuf();
        nodes.push(<strong key={key++}>{inline(text.slice(i + 2, end), onLink, inLink)}</strong>);
        i = end + 2;
        continue;
      }
    }
    if (ch === "~" && text.startsWith("~~", i)) {
      const end = findClose(text, i + 2, "~~");
      if (end > i + 2) {
        flushBuf();
        nodes.push(<del key={key++}>{inline(text.slice(i + 2, end), onLink, inLink)}</del>);
        i = end + 2;
        continue;
      }
    }
    if (ch === "*" && text[i + 1] !== "*" && i + 1 < text.length && !/\s/.test(text[i + 1])) {
      const end = findClose(text, i + 1, "*");
      if (end > i + 1) {
        flushBuf();
        nodes.push(<em key={key++}>{inline(text.slice(i + 1, end), onLink, inLink)}</em>);
        i = end + 1;
        continue;
      }
    }
    if (!inLink && (ch === "h" || ch === "H")) {
      const um = matchBareUrl(text, i);
      if (um) {
        flushBuf();
        nodes.push(
          <a key={key++} href={um.url} target="_blank" rel="noreferrer" onClick={onLink}>
            {um.url.replace(HTTP_SCHEME_RE, "")}
          </a>,
        );
        i = um.end;
        continue;
      }
    }
    buf += ch;
    i++;
  }
  flushBuf();
  return nodes;
}

// Renders the small subset of markdown the inbox routine writes: paragraphs, "- " lists,
// **bold**, *italic*, ~~strike~~, `code` (including clickable URLs), [links](url) and bare URLs.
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
