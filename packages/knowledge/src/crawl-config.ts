import { z } from 'zod';

export const MAX_PAGES = 500;

const patterns = z.array(z.string().trim().min(1).max(500)).max(50).default([]);
/** `kb_sources.config` of a crawl. Patterns match the path; `*` matches anything. */
export const CrawlConfig = z.object({
  url: z.string().min(1).max(2_000),
  include: patterns,
  exclude: patterns,
  maxPages: z.number().int().min(1).max(MAX_PAGES).default(100),
});
export type CrawlConfig = z.infer<typeof CrawlConfig>;
