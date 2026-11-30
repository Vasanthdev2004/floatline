import fs from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

// A small renderer for the two policy documents in the repository root (PERMISSIONS.md and
// DISPUTE-POLICY.md, copied to web/content by scripts/sync-docs.mjs). It covers what they use:
// headings, paragraphs, bullet and numbered lists, tables, bold, code and links. Their text is shown
// as written; nothing is added to it. The output is set in the design system's .doc-prose column
// (globals.css): 760px, list markers in faint grey, identifiers only break inside code.

// Links between the two documents point at their sections on /rules. A link whose text is the bare
// file name ("PERMISSIONS.md") reads as the section's name instead; other link text is kept.
const LINKS: Record<string, [href: string, name: string]> = {
  "PERMISSIONS.md": ["/rules/#powers", "Owner powers"],
  "DISPUTE-POLICY.md": ["/rules/#disputes", "Dispute policy"],
};

// Column widths for the documents' two table shapes (power | function | limit, and move | signed by |
// money): at lg the column is about 726px; 30% (218px) holds the longest function name,
// JobVault.setMaxJobPayment, and the last column carries the long limits.
const WIDTHS: Record<number, string[]> = { 3: ["w-[26%]", "w-[30%]", "w-[44%]"] };

/**
 * Inline code with a break opportunity after each dot: `JobVault.` then `setPaused`. A wrapped
 * identifier keeps its chip on both lines (box-decoration-break). In table cells (`cell`) it breaks
 * only at that dot, never mid-word; in running text it may still break anywhere (.doc-prose code).
 */
function code(text: string, key: string, cell: boolean): ReactNode {
  const parts = text.split(/(?<=\.)/);
  return (
    <code key={key} className={cn("[-webkit-box-decoration-break:clone] [box-decoration-break:clone]", cell && "[overflow-wrap:normal]")}>
      {parts.flatMap((p, i) => (i ? [<wbr key={`w${i}`} />, p] : [p]))}
    </code>
  );
}

function inline(text: string, key: string, cell = false): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)]+)\)/g;
  let last = 0,
    m: RegExpExecArray | null,
    i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(<strong key={`${key}b${i}`}>{m[1]}</strong>);
    else if (m[2]) out.push(code(m[2], `${key}c${i}`, cell));
    else if (m[3]) {
      const to = LINKS[m[4]];
      out.push(
        <a key={`${key}a${i}`} href={to ? to[0] : m[4]}>
          {to && m[3] === m[4] ? to[1] : m[3]}
        </a>,
      );
    }
    last = m.index + m[0].length;
    i++;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({
  file,
  skip = [],
  box = [],
  level = 3,
  className,
}: {
  file: string;
  skip?: string[];
  /** Sections set apart under a hairline (the risk notice), their text unchanged. */
  box?: string[];
  level?: 2 | 3;
  className?: string;
}) {
  const src = fs.readFileSync(path.join(process.cwd(), "content", file), "utf8").replace(/\r\n/g, "\n");
  const lines = src.split("\n");
  const doc = file.replace(/\.md$/i, "").toLowerCase();
  const out: ReactNode[] = [];
  let i = 0,
    k = 0,
    skipping = false;
  // a section named in `box` is collected here and set under a hairline: a block, not a card
  let boxed: { id: string; nodes: ReactNode[] } | null = null;
  const put = (node: ReactNode) => {
    (boxed ? boxed.nodes : out).push(node);
  };
  const closeBox = () => {
    if (boxed)
      out.push(
        <aside key={k++} aria-labelledby={boxed.id} className="mt-10 border-t border-line-strong pt-6 [&>*+*]:mt-4 [&>*:first-child]:mt-0">
          {boxed.nodes}
        </aside>,
      );
    boxed = null;
  };
  const H = level === 2 ? "h2" : "h3";
  const Sub = level === 2 ? "h3" : "h4";
  while (i < lines.length) {
    const line = lines[i];
    if (/^# /.test(line)) {
      // the document's own title: the page gives it
      i++;
      continue;
    }
    const h = line.match(/^(##+) (.*)$/);
    if (h) {
      const title = h[2].trim();
      skipping = skip.includes(title);
      let id: string | undefined;
      if (h[1].length === 2) {
        closeBox();
        if (!skipping && box.includes(title)) {
          id = `${doc}-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
          boxed = { id, nodes: [] };
        }
      }
      if (!skipping) {
        const Tag = h[1].length === 2 ? H : Sub;
        put(
          <Tag key={k++} id={id}>
            {inline(title, `h${k}`)}
          </Tag>,
        );
      }
      i++;
      continue;
    }
    if (skipping || !line.trim()) {
      i++;
      continue;
    }
    if (line.startsWith(">")) {
      // deployment notes to the team
      while (i < lines.length && lines[i].startsWith(">")) i++;
      continue;
    }
    if (line.startsWith("|")) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i].startsWith("|")) {
        rows.push(
          lines[i]
            .split("|")
            .slice(1, -1)
            .map((c) => c.trim()),
        );
        i++;
      }
      const [head, , ...body] = rows;
      const widths = WIDTHS[head.length] || [];
      const t = k++;
      // Tablets and up: a table. Phones: one block per row, the first cell as its title.
      put(
        <table key={`${t}t`} className="hidden md:block">
          <thead>
            <tr>
              {head.map((c, j) => (
                <th key={j} scope="col" className={widths[j]}>
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((r, ri) => (
              <tr key={ri}>
                {r.map((c, j) => (
                  <td key={j} className={j === 0 ? "text-ink" : undefined}>
                    {inline(c, `t${t}${ri}${j}`, true)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      );
      put(
        <div key={`${t}l`} className="border-t border-line md:hidden">
          {body.map((r, ri) => (
            <div key={ri} className="border-b border-line py-4">
              <p className="t-body text-ink">{inline(r[0], `m${t}${ri}`, true)}</p>
              <dl className="mt-2 space-y-2">
                {r.slice(1).map((c, j) => (
                  <div key={j}>
                    <dt className="t-micro text-faint">{head[j + 1]}</dt>
                    <dd className="t-body mt-1 text-muted">{inline(c, `m${t}${ri}${j}`, true)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>,
      );
      continue;
    }
    const bullet = /^- /,
      numbered = /^\d+\. /;
    if (bullet.test(line) || numbered.test(line)) {
      const ordered = numbered.test(line);
      const items: string[] = [];
      while (i < lines.length && (bullet.test(lines[i]) || numbered.test(lines[i]) || /^ {2,}\S/.test(lines[i]))) {
        if (/^ {2,}\S/.test(lines[i])) items[items.length - 1] += " " + lines[i].trim();
        else items.push(lines[i].replace(ordered ? numbered : bullet, ""));
        i++;
      }
      const List = ordered ? "ol" : "ul";
      put(
        <List key={k++}>
          {items.map((it, j) => (
            <li key={j}>{inline(it, `l${k}${j}`)}</li>
          ))}
        </List>,
      );
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#|\||>|- |\d+\. )/.test(lines[i])) {
      para.push(lines[i].trim());
      i++;
    }
    put(<p key={k++}>{inline(para.join(" "), `p${k}`)}</p>);
  }
  closeBox();
  return <div className={cn("doc-prose", className)}>{out}</div>;
}
