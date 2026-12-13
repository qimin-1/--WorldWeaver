import { describe, expect, it } from 'vitest';

import { parseInline, parseMessage, type ChatBlock } from './message-format';

function block<T extends ChatBlock['kind']>(
  blocks: ChatBlock[],
  kind: T,
): Extract<ChatBlock, { kind: T }> {
  const found = blocks.find((item) => item.kind === kind);
  if (found === undefined) throw new Error('expected a ' + kind + ' block');
  return found as Extract<ChatBlock, { kind: T }>;
}

describe('parseInline', () => {
  it('keeps plain text plain and marks code and bold', () => {
    expect(parseInline('CPU **26**，见 `server.metrics`')).toEqual([
      { text: 'CPU ' },
      { text: '26', bold: true },
      { text: '，见 ' },
      { text: 'server.metrics', code: true },
    ]);
  });

  it('turns only http(s) links into anchors, and leaves anything else as text', () => {
    expect(parseInline('[文档](https://example.test/a)')).toEqual([
      { text: '文档', href: 'https://example.test/a' },
    ]);
    const unsafe = parseInline('[x](javascript:alert(1))');
    expect(unsafe.some((span) => span.href !== undefined)).toBe(false);
    expect(unsafe.map((span) => span.text).join('')).toBe('[x](javascript:alert(1))');
  });
});

describe('parseMessage', () => {
  it('renders a markdown table as header and rows', () => {
    const table = block(
      parseMessage(
        ['| 项目 | 值 |', '| --- | --- |', '| 电量 | 63 |', '| 温度 | 28.6 |'].join('\n'),
      ),
      'table',
    );
    expect(table.header.map((cell) => cell.map((span) => span.text))).toEqual([['项目'], ['值']]);
    expect(table.rows.map((row) => row.map((cell) => cell.map((span) => span.text)))).toEqual([
      [['电量'], ['63']],
      [['温度'], ['28.6']],
    ]);
  });

  it('groups bullet lines and keeps paragraphs separate', () => {
    const blocks = parseMessage(['先说一句。', '', '- 一', '- 二', '', '结尾'].join('\n'));
    expect(blocks.map((item) => item.kind)).toEqual(['paragraph', 'list', 'paragraph']);
    expect(block(blocks, 'list').items.map((item) => item.map((span) => span.text))).toEqual([
      ['一'],
      ['二'],
    ]);
  });

  it('keeps a fenced block as literal text and never interprets markup', () => {
    const blocks = parseMessage(['```', '<script>alert(1)</script>', '```'].join('\n'));
    expect(block(blocks, 'code').text).toBe('<script>alert(1)</script>');

    const raw = parseMessage('<img src=x onerror=alert(1)>');
    expect(block(raw, 'paragraph').lines[0]?.map((span) => span.text)).toEqual([
      '<img src=x onerror=alert(1)>',
    ]);
    expect(raw.some((item) => item.kind === 'table' || item.kind === 'code')).toBe(false);
  });
});
