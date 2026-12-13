/**
 * Chat text parsing.
 *
 * Agent replies arrive as Markdown (headings, lists, fenced code, and tables — the manager uses
 * tables constantly for readings). Showing that source verbatim is what made the conversation
 * dense and hard to scan.
 *
 * This module returns structured blocks, never HTML. The renderer component prints text through
 * Vue's normal escaping, so a message cannot inject markup; only http(s) links become anchors.
 */

export interface InlineSpan {
  readonly text: string;
  readonly bold?: boolean;
  readonly code?: boolean;
  readonly href?: string;
}

export type ChatBlock =
  | { readonly kind: 'paragraph'; readonly lines: readonly (readonly InlineSpan[])[] }
  | { readonly kind: 'heading'; readonly spans: readonly InlineSpan[] }
  | {
      readonly kind: 'list';
      readonly ordered: boolean;
      readonly items: readonly (readonly InlineSpan[])[];
    }
  | { readonly kind: 'code'; readonly text: string }
  | {
      readonly kind: 'table';
      readonly header: readonly (readonly InlineSpan[])[];
      readonly rows: readonly (readonly (readonly InlineSpan[])[])[];
    }
  | { readonly kind: 'quote'; readonly spans: readonly InlineSpan[] };

function pushText(spans: InlineSpan[], text: string, bold = false): void {
  if (text.length === 0) return;
  const last = spans[spans.length - 1];
  if (last !== undefined && last.bold === bold && last.code !== true && last.href === undefined) {
    spans[spans.length - 1] = { text: last.text + text, ...(bold ? { bold: true } : {}) };
    return;
  }
  spans.push({ text, ...(bold ? { bold: true } : {}) });
}

/**
 * Bold, inline code and http(s) links inside one block-level line.
 *
 * Plain segments are kept as text spans; there is no HTML string anywhere in this module.
 */
export function parseInline(value: string): InlineSpan[] {
  const spans: InlineSpan[] = [];
  const codeParts = value.split('`');
  codeParts.forEach((part, index) => {
    if (index % 2 === 1) {
      if (part.length > 0) spans.push({ text: part, code: true });
      return;
    }
    let rest = part;
    while (rest.length > 0) {
      const boldAt = rest.indexOf('**');
      const linkAt = rest.indexOf('[');
      const nextBold = boldAt >= 0 && rest.indexOf('**', boldAt + 2) >= 0 ? boldAt : -1;
      const nextLink =
        linkAt >= 0 && /^\[[^\]]+\]\(https?:\/\/[^\s)]+\)/.test(rest.slice(linkAt)) ? linkAt : -1;
      const at =
        nextBold === -1 ? nextLink : nextLink === -1 ? nextBold : Math.min(nextBold, nextLink);

      if (at === -1) {
        pushText(spans, rest);
        break;
      }
      if (at > 0) pushText(spans, rest.slice(0, at));

      if (at === nextBold) {
        const close = rest.indexOf('**', at + 2);
        const text = rest.slice(at + 2, close);
        if (text.length > 0) spans.push({ text, bold: true });
        rest = rest.slice(close + 2);
      } else {
        const match = rest.slice(at).match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/);
        if (match === null) {
          pushText(spans, rest.slice(at, at + 1));
          rest = rest.slice(at + 1);
          continue;
        }
        spans.push({ text: match[1] ?? '', href: match[2] ?? '' });
        rest = rest.slice(at + (match[0]?.length ?? 0));
      }
    }
  });
  return spans;
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function isTableStart(lines: readonly string[], index: number): boolean {
  const head = lines[index]?.trim() ?? '';
  const separator = lines[index + 1]?.trim() ?? '';
  return head.includes('|') && /^\|?\s*:?-{2,}:?(\s*\|\s*:?-{2,}:?)*\s*\|?$/.test(separator);
}

function tableAt(
  lines: readonly string[],
  index: number,
): { readonly block: ChatBlock; readonly next: number } {
  const header = splitRow(lines[index] ?? '').map(parseInline);
  let cursor = index + 2;
  const rows: InlineSpan[][][] = [];
  while (cursor < lines.length) {
    const line = lines[cursor] ?? '';
    if (line.trim().length === 0 || !line.includes('|')) break;
    rows.push(splitRow(line).map(parseInline));
    cursor += 1;
  }
  return { block: { kind: 'table', header, rows }, next: cursor };
}

function listAt(
  lines: readonly string[],
  index: number,
  ordered: boolean,
): { readonly block: ChatBlock; readonly next: number } {
  const items: InlineSpan[][] = [];
  let cursor = index;
  while (cursor < lines.length) {
    const line = lines[cursor] ?? '';
    const match = ordered ? line.match(/^\s*\d+[.)]\s+(.+)$/) : line.match(/^\s*[-*]\s+(.+)$/);
    if (match === null) break;
    items.push(parseInline(match[1] ?? ''));
    cursor += 1;
  }
  return { block: { kind: 'list', ordered, items }, next: cursor };
}

function startsBlock(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? '';
  const trimmed = line.trim();
  return (
    trimmed.length === 0 ||
    trimmed.startsWith('```') ||
    /^#{1,4}\s+/.test(trimmed) ||
    /^\s*[-*]\s+/.test(line) ||
    /^\s*\d+[.)]\s+/.test(line) ||
    trimmed.startsWith('> ') ||
    isTableStart(lines, index)
  );
}

/** Parse a message body into renderable blocks. */
export function parseMessage(raw: string): ChatBlock[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ChatBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? '';
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      index += 1;
      continue;
    }

    if (trimmed.startsWith('```')) {
      index += 1;
      const code: string[] = [];
      while (index < lines.length && !(lines[index] ?? '').trim().startsWith('```')) {
        code.push(lines[index] ?? '');
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ kind: 'code', text: code.join('\n') });
      continue;
    }

    const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (heading !== null) {
      blocks.push({ kind: 'heading', spans: parseInline(heading[2] ?? '') });
      index += 1;
      continue;
    }

    if (isTableStart(lines, index)) {
      const table = tableAt(lines, index);
      blocks.push(table.block);
      index = table.next;
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const list = listAt(lines, index, false);
      blocks.push(list.block);
      index = list.next;
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      const list = listAt(lines, index, true);
      blocks.push(list.block);
      index = list.next;
      continue;
    }

    if (trimmed.startsWith('> ')) {
      blocks.push({ kind: 'quote', spans: parseInline(trimmed.slice(2)) });
      index += 1;
      continue;
    }

    const paragraph: InlineSpan[][] = [parseInline(trimmed)];
    index += 1;
    while (index < lines.length && !startsBlock(lines, index)) {
      paragraph.push(parseInline((lines[index] ?? '').trim()));
      index += 1;
    }
    blocks.push({ kind: 'paragraph', lines: paragraph });
  }

  return blocks;
}
