"use client";

import type { ReactNode } from "react";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import type { CheckedDoc } from "@/lib/api";
import { cn } from "@/lib/utils";

// Delivered work and briefs are written by other parties, so they are rendered here as plain React
// elements: no HTML from the file ever reaches the page. Covered: headings, paragraphs, bullet and
// numbered lists, tables, fenced code, bold, inline code and links (http and https only, opened
// away from the site). Anything else shows as the text it is. Styled by .doc-prose (globals.css).

function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0,
    m: RegExpExecArray | null,
    i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(<strong key={`${key}b${i}`}>{m[1]}</strong>);
    else if (m[2]) out.push(<code key={`${key}c${i}`}>{m[2]}</code>);
    else if (m[3]) {
      out.push(
        /^https?:\/\//i.test(m[4]) ? (
          <a key={`${key}a${i}`} href={m[4]} target="_blank" rel="nofollow noopener noreferrer">
            {m[3]}
          </a>
        ) : (
          m[3]
        ),
      );
    }
    last = m.index + m[0].length;
    i++;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** A report or brief as typeset text. `skipTitle` leaves out a leading "# " line the page already shows. */
export function DocText({ text, skipTitle, className }: { text: string; skipTitle?: boolean; className?: string }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: ReactNode[] = [];
  let i = 0,
    k = 0,
    titled = false;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    if (line.startsWith("```")) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) code.push(lines[i++]);
      i++;
      out.push(
        <pre key={k++} className="overflow-x-auto rounded-ctl border border-line bg-raised p-4 text-[13px] leading-6">
          <code className="!bg-transparent !p-0">{code.join("\n")}</code>
        </pre>,
      );
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      const depth = h[1].length;
      i++;
      if (depth === 1 && skipTitle && !titled) {
        titled = true;
        continue;
      }
      const Tag = depth <= 2 ? "h2" : depth === 3 ? "h3" : "h4";
      out.push(<Tag key={k++}>{inline(h[2].trim(), `h${k}`)}</Tag>);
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
      const [head, ...rest] = rows;
      const body = rest.filter((r) => !r.every((c) => /^:?-{2,}:?$/.test(c)));
      const t = k++;
      out.push(
        <div key={t} className="-mx-1 overflow-x-auto px-1">
          <table className="min-w-full">
            <thead>
              <tr>
                {head.map((c, j) => (
                  <th key={j} scope="col" className="whitespace-nowrap">
                    {inline(c, `th${t}${j}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {body.map((r, ri) => (
                <tr key={ri}>
                  {r.map((c, j) => (
                    <td key={j} className={cn("tabular-nums", j === 0 && "text-ink")}>
                      {inline(c, `td${t}${ri}${j}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    const bullet = /^\s*[-*] /,
      numbered = /^\s*\d+\. /;
    if (bullet.test(line) || numbered.test(line)) {
      const ordered = numbered.test(line);
      const items: string[] = [];
      while (i < lines.length && (bullet.test(lines[i]) || numbered.test(lines[i]))) items.push(lines[i++].replace(ordered ? numbered : bullet, ""));
      const List = ordered ? "ol" : "ul";
      const t = k++;
      out.push(
        <List key={t}>
          {items.map((it, j) => (
            <li key={j}>{inline(it, `l${t}${j}`)}</li>
          ))}
        </List>,
      );
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|\||```|\s*[-*] |\s*\d+\. )/.test(lines[i])) para.push(lines[i++].trim());
    out.push(<p key={k++}>{inline(para.join(" "), `p${k}`)}</p>);
  }
  return <div className={cn("doc-prose", className)}>{out}</div>;
}

/**
 * Whether the bytes on screen are the ones the chain points at, worked out in this browser: the
 * file's keccak256 against the job's hash. Said in words with a muted mark, never a coloured dot.
 */
export function HashCheck({ doc, what, className }: { doc: CheckedDoc | null; what: "report" | "brief"; className?: string }) {
  if (!doc || doc.state === "loading") return <p className={cn("t-small text-faint", className)}>Checking the {what} against the hash on chain…</p>;
  if (doc.state === "missing") return <p className={cn("t-small text-faint", className)}>Nobody has published this {what} yet. Its hash is on chain; the file is with the parties.</p>;
  if (doc.state === "error") return <p className={cn("t-small text-faint", className)}>The {what} could not be loaded just now.</p>;
  const kb = doc.size < 1024 ? `${doc.size} bytes` : `${(doc.size / 1024).toFixed(1)} KB`;
  return doc.matches ? (
    <p className={cn("t-small flex items-start gap-2 text-muted", className)}>
      <ShieldCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-good" />
      <span>
        <span className="text-ink">Matches the chain.</span> Your browser hashed these {kb} and got the exact hash the job carries on chain.
      </span>
    </p>
  ) : (
    <p className={cn("t-small flex items-start gap-2 text-danger", className)}>
      <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
      <span>Does not match the chain. These bytes hash to {doc.got.slice(0, 10)}…, not the job&apos;s hash. Do not rely on this file.</span>
    </p>
  );
}
