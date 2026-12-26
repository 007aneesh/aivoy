import * as cheerio from 'cheerio';

/** What the crawler needs from a page besides its text. */
export interface PageInfo {
  title: string | null;
  noindex: boolean;
  /** As written in the page, relative to `base`. Empty when the page says nofollow. */
  links: string[];
  base: string | null;
}

export interface Sitemap {
  pages: string[];
  sitemaps: string[];
}

/** More than a real page has, and a limit on what one page can add to the crawl's memory. */
const MAX_LINKS = 10_000;

export function readPage(bytes: Uint8Array): PageInfo {
  const $ = cheerio.load(new TextDecoder().decode(bytes));
  const directives = $('meta[name=robots i]').attr('content')?.toLowerCase() ?? '';
  return {
    title: $('title').first().text().trim().slice(0, 300) || null,
    noindex: directives.includes('noindex'),
    links: directives.includes('nofollow') ? [] : $('a[href]').slice(0, MAX_LINKS).toArray().map((a) => $(a).attr('href')!),
    base: $('base[href]').attr('href') ?? null,
  };
}

export function readSitemap(bytes: Uint8Array): Sitemap {
  const $ = cheerio.load(new TextDecoder().decode(bytes), { xml: true });
  const texts = (selector: string) => $(selector).toArray().map((loc) => $(loc).text().trim());
  return { pages: texts('urlset > url > loc'), sitemaps: texts('sitemapindex > sitemap > loc') };
}
