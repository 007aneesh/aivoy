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
