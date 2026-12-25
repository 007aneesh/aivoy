import { describe, expect, it } from 'vitest';
import { CHUNK, chunkMarkdown, countTokens, embeddingText } from './chunk';

const sentence = (i: number) => `Sentence number ${i} explains one small fact about the refund policy in plain words.`;
const paragraph = (n: number, from = 0) => Array.from({ length: n }, (_, i) => sentence(from + i)).join(' ');

describe('chunkMarkdown', () => {
  it('keeps each section with its heading path', () => {
    const chunks = chunkMarkdown(`# Guide\n\n${paragraph(10)}\n\n## Refunds\n\n${paragraph(10)}\n\n### Cards\n\n${paragraph(10)}\n\n## Shipping\n\n${paragraph(10)}`);
    expect(chunks.map((c) => c.headingPath)).toEqual([['Guide'], ['Guide', 'Refunds'], ['Guide', 'Refunds', 'Cards'], ['Guide', 'Shipping']]);
    expect(chunks.map((c) => c.position)).toEqual([0, 1, 2, 3]);
  });

  it('joins sections too small to stand alone, keeping the crossed heading in the text', () => {
    const [only, ...rest] = chunkMarkdown('# FAQ\n\n## Do you ship abroad?\n\nYes.\n\n## Do you gift wrap?\n\nNo.');
    expect(rest).toEqual([]);
    expect(only!.headingPath).toEqual(['FAQ']);
    expect(only!.content).toContain('## Do you gift wrap?');
  });

  it('splits a long section within the limit, overlapping, without losing a sentence', () => {
    const chunks = chunkMarkdown(`# Long\n\n${Array.from({ length: 12 }, (_, i) => paragraph(8, i * 8)).join('\n\n')}`);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(c.tokens).toBeLessThanOrEqual(CHUNK.max);
    const all = chunks.map((c) => c.content).join('\n');
    for (let i = 0; i < 96; i++) expect(all).toContain(sentence(i));
    const lastSentence = chunks[0]!.content.split(/(?<=\.)\s+/).at(-1)!;
    expect(chunks[1]!.content.startsWith(lastSentence) || chunks[1]!.content.includes(lastSentence)).toBe(true);
  });

  it('keeps a table whole when it fits and repeats its header when it does not', () => {
    const table = (rows: number) => `| Plan | Price |\n| --- | --- |\n${Array.from({ length: rows }, (_, i) => `| Plan ${i} with a longer name | $${i} per month |`).join('\n')}`;
    expect(chunkMarkdown(`# P\n\n${paragraph(3)}\n\n${table(5)}`)).toHaveLength(1);
    const big = chunkMarkdown(`# P\n\n${table(200)}`);
    expect(big.length).toBeGreaterThan(1);
    for (const c of big) expect(c.content).toContain('| Plan | Price |\n| --- | --- |');
    expect(big.map((c) => c.content).join('\n')).toContain('| Plan 199 with a longer name | $199 per month |');
  });

  it('does not read a comment in a code block as a heading', () => {
    const [c] = chunkMarkdown('# Setup\n\n```bash\n# install first\nnpm i\n```');
    expect(c!.headingPath).toEqual(['Setup']);
    expect(c!.content).toContain('# install first');
  });

  it('cuts text without spaces, and counts non-Latin scripts as denser', () => {
    for (const c of chunkMarkdown('x'.repeat(20_000))) expect(c.tokens).toBeLessThanOrEqual(CHUNK.max);
    for (const c of chunkMarkdown('退款政策'.repeat(3_000))) expect(c.tokens).toBeLessThanOrEqual(CHUNK.max);
    expect(countTokens('धनवापसी')).toBeGreaterThan(countTokens('refunds'));
  });

  it('names what a passage is about in the embedded text', () => {
    expect(embeddingText('Pricing', { headingPath: ['Pricing', 'Pro'], content: 'It costs $20.' })).toBe('Pricing > Pro\n\nIt costs $20.');
  });
});
