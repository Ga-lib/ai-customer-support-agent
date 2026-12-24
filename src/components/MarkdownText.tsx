import React from "react";

interface MarkdownTextProps {
  text: string;
}

function renderInline(line: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[\d+\]|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let partIdx = 0;

  while ((match = pattern.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${partIdx++}`;

    if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code key={key} className="inline-code">
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("[") && token.endsWith("]")) {
      nodes.push(
        <span key={key} className="citation-pill">
          {token.slice(1, -1)}
        </span>
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes;
}

export const MarkdownText: React.FC<MarkdownTextProps> = ({ text }) => {
  const lines = text.split(/\r?\n/);
  const elements: React.ReactNode[] = [];
  let listItems: string[] = [];

  const flushList = (idx: number) => {
    if (listItems.length === 0) return;
    elements.push(
      <ul key={`ul-${idx}`} className="md-list">
        {listItems.map((item, i) => (
          <li key={`li-${idx}-${i}`}>{renderInline(item, `li-${idx}-${i}`)}</li>
        ))}
      </ul>
    );
    listItems = [];
  };

  lines.forEach((rawLine, idx) => {
    const line = rawLine.trim();
    if (!line) {
      flushList(idx);
      return;
    }
    if (line === "---") {
      flushList(idx);
      elements.push(<hr key={`hr-${idx}`} className="md-hr" />);
      return;
    }
    const bulletMatch = line.match(/^[-*]\s+(.+)$/);
    if (bulletMatch) {
      listItems.push(bulletMatch[1]);
      return;
    }
    const numMatch = line.match(/^\d+\.\s+(.+)$/);
    if (numMatch) {
      listItems.push(numMatch[1]);
      return;
    }
    flushList(idx);

    if (line.startsWith("> ")) {
      elements.push(
        <blockquote key={`bq-${idx}`} className="md-quote">
          {renderInline(line.slice(2), `bq-${idx}`)}
        </blockquote>
      );
      return;
    }
    const headingMatch = line.match(/^#{1,3}\s+(.+)$/);
    if (headingMatch) {
      elements.push(
        <h4 key={`h-${idx}`} className="md-heading">
          {renderInline(headingMatch[1], `h-${idx}`)}
        </h4>
      );
      return;
    }

    elements.push(
      <p key={`p-${idx}`} className="md-paragraph">
        {renderInline(line, `p-${idx}`)}
      </p>
    );
  });

  flushList(lines.length);
  return <div className="md-body">{elements}</div>;
};
