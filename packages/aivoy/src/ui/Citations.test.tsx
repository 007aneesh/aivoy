import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Citation, Message } from '../core/types';
import { MessageBubble } from './MessageBubble';

const cite = (number: number, offset: number, over: Partial<Citation> = {}): Citation => ({ number, title: `Doc ${number}`, headingPath: [], url: null, offset, ...over });
const html = (text: string, citations?: Citation[]) => renderToStaticMarkup(<MessageBubble message={{ id: 'a', role: 'assistant', createdAt: 0, parts: [{ kind: 'text', text, citations }] } satisfies Message} />);

describe('citations', () => {
  it('shows a number at each citation and every source once', () => {
    const out = html('One two', [cite(1, 3, { url: 'https://e.com/a', headingPath: ['Doc 1', 'Plans'] }), cite(2, 3), cite(1, 7)]);
    expect(out.replace(/<[^>]+>/g, '')).toBe('One12 two11Doc 1: Plans2Doc 2');
    expect(out).toContain('<a href="https://e.com/a" target="_blank" rel="noopener noreferrer">Doc 1: Plans</a>');
  });

  it('never links anything but web addresses, and escapes titles', () => {
    const out = html('x', [cite(1, 1, { url: 'javascript:alert(1)', title: '<img src=x>' })]);
    expect(out).not.toContain('href');
    expect(out).not.toContain('<img');
  });

  it('leaves an answer without citations as it was', () => {
    expect(html('Plain')).toBe('<div class="aivoy-msg aivoy-msg--assistant"><div class="aivoy-msg__inner"><div class="aivoy-msg__text">Plain</div></div></div>');
  });
});

describe('bold text', () => {
  const body = (out: string) => out.match(/aivoy-msg__text">(.*?)<\/div>/s)?.[1] ?? '';
  const strip = (out: string) => body(out).replace(/<sup.*?<\/sup>/g, '^');

  it('shows bold instead of asterisks', () => {
    expect(body(html('Send it to the **Lindqvist depot**. **A**'))).toBe('Send it to the <strong>Lindqvist depot</strong>. <strong>A</strong>');
  });

  it('keeps each citation where it stands, next to or inside bold', () => {
    const text = 'To **the depot** now';
    expect(strip(html(text, [cite(1, 16)]))).toBe('To <strong>the depot</strong>^ now');
    expect(strip(html(text, [cite(1, 14)]))).toBe('To <strong>the depot</strong>^ now');
    expect(strip(html(text, [cite(1, 8)]))).toBe('To <strong>the</strong>^<strong> depot</strong> now');
  });

  it('leaves asterisks that are not bold', () => {
    for (const text of ['2 ** 3 ** 4', '**not closed', '**one\ntwo**', '****', 'a * b']) expect(body(html(text))).toBe(text);
  });

  it('escapes what is inside bold', () => {
    expect(body(html('**<img src=x>**'))).toBe('<strong>&lt;img src=x&gt;</strong>');
  });

  it("shows a visitor's own message as they typed it", () => {
    const out = renderToStaticMarkup(<MessageBubble message={{ id: 'u', role: 'user', createdAt: 0, parts: [{ kind: 'text', text: '**hi**' }] }} />);
    expect(body(out)).toBe('**hi**');
  });
});
