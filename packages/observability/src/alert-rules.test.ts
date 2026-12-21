/**
 * Contract between the code and deploy/prometheus/aivoy-alerts.yml: every
 * metric a rule uses must be one the code records, under the name the
 * Prometheus exporter gives it (checked in telemetry.test.ts: counters get
 * `_total`, histograms `_bucket`, `_sum` and `_count`). A renamed instrument
 * fails here instead of silently disabling its alert.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '../../..');
const SOURCES = ['packages', 'apps/runtime/src', 'apps/cloud/lib'];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

function exportedNames(): Set<string> {
  const names = new Set<string>();
  const pattern = /create(Counter|Histogram|UpDownCounter)\(\s*'(aivoy\.[a-z_.]+)'/g;
  for (const dir of SOURCES) {
    for (const file of walk(join(root, dir))) {
      for (const [, kind, name] of readFileSync(file, 'utf8').matchAll(pattern)) {
        const base = name!.replace(/\./g, '_');
        if (kind === 'Counter') names.add(`${base}_total`);
        else if (kind === 'Histogram') for (const s of ['_bucket', '_sum', '_count']) names.add(base + s);
        else names.add(base);
      }
    }
  }
  return names;
}

describe('alert rules', () => {
  const rules = readFileSync(join(root, 'deploy/prometheus/aivoy-alerts.yml'), 'utf8');
  const exprs = [...rules.matchAll(/expr: (\|\n(?:\s{10,}.*\n)+|.*)/g)].map((m) => m[1]!);
  const used = new Set(exprs.flatMap((e) => [...e.matchAll(/\b(aivoy_[a-z_]+)/g)].map((m) => m[1]!)));

  it('finds the rules and the instruments', () => {
    expect(exprs.length).toBeGreaterThanOrEqual(13);
    expect(exportedNames().size).toBeGreaterThan(10);
  });

  it('uses only metrics the code records', () => {
    const known = exportedNames();
    expect([...used].filter((m) => !known.has(m))).toEqual([]);
  });
});
