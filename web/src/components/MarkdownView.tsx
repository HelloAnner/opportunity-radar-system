import type { ReactNode } from "react";

function isSafeUrl(url: string): boolean {
  return /^https?:\/\/\S+$/i.test(url.trim());
}

/**
 * Safely renders inline Markdown into React elements without dangerouslySetInnerHTML.
 * Supports: [label](url), **bold** (including stray inner whitespace), *italic*,
 * `code`, bare https:// URLs, and [src:N] / [1] citation pills.
 */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRe =
    /(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([\s\S]+?)\*\*|`([^`]+)`|(?<!\*)\*([^*\n]+)\*(?!\*)|(https?:\/\/[^\s<>()]+)|\[(src:\d+|\d+)\])/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const full = match[0];
    const linkLabel = match[2];
    const linkUrl = match[3];
    const boldText = match[4];
    const codeText = match[5];
    const italicText = match[6];
    const bareUrl = match[7];
    const citeText = match[8];
    const key = `${keyPrefix}-${idx++}`;

    if (linkLabel !== undefined && linkUrl !== undefined && isSafeUrl(linkUrl)) {
      nodes.push(
        <a key={key} href={linkUrl} target="_blank" rel="noreferrer" className="md-link">
          {linkLabel}
        </a>,
      );
    } else if (boldText !== undefined) {
      nodes.push(
        <strong key={key} className="md-strong">
          {boldText.trim()}
        </strong>,
      );
    } else if (codeText !== undefined) {
      nodes.push(
        <code key={key} className="md-code">
          {codeText}
        </code>,
      );
    } else if (italicText !== undefined) {
      nodes.push(<em key={key}>{italicText}</em>);
    } else if (bareUrl !== undefined && isSafeUrl(bareUrl)) {
      const cleaned = bareUrl.replace(/[.,;，。；、）)]+$/, "");
      const suffix = bareUrl.slice(cleaned.length);
      nodes.push(
        <a key={key} href={cleaned} target="_blank" rel="noreferrer" className="md-link">
          {cleaned}
        </a>,
      );
      if (suffix) nodes.push(suffix);
    } else if (citeText !== undefined) {
      nodes.push(
        <span key={key} className="md-cite">
          {citeText}
        </span>,
      );
    } else {
      nodes.push(full);
    }

    lastIndex = match.index + full.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

export function MarkdownView({ content, className }: { content: string; className?: string }) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <pre key={`b-${blockKey++}`} className="md-pre">
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(<hr key={`b-${blockKey++}`} className="md-hr" />);
      i += 1;
      continue;
    }

    // Headings (# .. ####)
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const text = headingMatch[2]!;
      const k = `b-${blockKey++}`;
      const children = renderInline(text, k);
      if (level === 1) blocks.push(<h1 key={k} className="md-h1">{children}</h1>);
      else if (level === 2) blocks.push(<h2 key={k} className="md-h2">{children}</h2>);
      else if (level === 3) blocks.push(<h3 key={k} className="md-h3">{children}</h3>);
      else blocks.push(<h4 key={k} className="md-h4">{children}</h4>);
      i += 1;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      const k = `b-${blockKey++}`;
      blocks.push(
        <blockquote key={k} className="md-blockquote">
          {quoteLines.map((ql, idx) => (
            <div key={`${k}-q-${idx}`}>{renderInline(ql, `${k}-q-${idx}`)}</div>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^[-*+]\s+/, ""));
        i += 1;
      }
      const k = `b-${blockKey++}`;
      blocks.push(
        <ul key={k} className="md-ul">
          {items.map((it, idx) => (
            <li key={`${k}-li-${idx}`}>{renderInline(it, `${k}-li-${idx}`)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      const k = `b-${blockKey++}`;
      blocks.push(
        <ol key={k} className="md-ol">
          {items.map((it, idx) => (
            <li key={`${k}-ol-${idx}`}>{renderInline(it, `${k}-ol-${idx}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph (coalesce consecutive non-special lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const t = lines[i]!.trim();
      if (
        !t ||
        t.startsWith("```") ||
        t.startsWith(">") ||
        /^#{1,4}\s+/.test(t) ||
        /^[-*+]\s+/.test(t) ||
        /^\d+\.\s+/.test(t) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(t)
      ) {
        break;
      }
      paraLines.push(t);
      i += 1;
    }
    const k = `b-${blockKey++}`;
    blocks.push(
      <p key={k} className="md-p">
        {paraLines.map((pl, idx) => (
          <span key={`${k}-p-${idx}`}>
            {idx > 0 ? <br /> : null}
            {renderInline(pl, `${k}-p-${idx}`)}
          </span>
        ))}
      </p>,
    );
  }

  return <div className={`md-view ${className ?? ""}`.trim()}>{blocks}</div>;
}
