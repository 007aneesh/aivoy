# Dependency advisories

What `pnpm audit --prod` still reports, and why each one is acceptable for now. Reviewed on 26 December 2026. Review it again before each release and whenever a new one appears.

## Fixed

| Package | What we did |
|---|---|
| `next`, `sharp` | Upgraded |
| `postcss` (inside Next.js) | Overridden in `package.json` and `pnpm-workspace.yaml`, because Next.js pins an old version. Remove the override once it moves |
| `js-cookie` | Gone with Clerk, which brought it |
| `semver` | Upgraded |

## Still reported

| Package | Severity | Can it happen here? | Way out |
|---|---|---|---|
| `@opentelemetry/exporter-prometheus`, `sdk-node` ([GHSA-q7rr-3cgh-j5r3](https://github.com/advisories/GHSA-q7rr-3cgh-j5r3)) | high | **It did.** One malformed request to the metrics port ended the process. aivoy now runs its own metrics server, so the faulty code is not used. Do not set `OTEL_METRICS_EXPORTER=prometheus`, which starts it again | OpenTelemetry 2 |
| `@opentelemetry/propagator-jaeger` ([GHSA-45rx-2jwx-cxfr](https://github.com/advisories/GHSA-45rx-2jwx-cxfr)) | high | No, unless you set `OTEL_PROPAGATORS=jaeger`. Do not | OpenTelemetry 2 |
| `@opentelemetry/core` | moderate | Only with tracing on, and Node.js limits request headers to 16 KB | OpenTelemetry 2 |
| `domutils` | high, moderate | **It did.** A crawled page with 100,000 nested tags took 51 seconds. Every page is now read in its own thread, with a time and a memory limit. `getFeed()` is not used | A `cheerio` release that uses domutils 4 |
| `parse5` ([GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84)) | high | No. It needs lone surrogates, which `TextDecoder` replaces before parsing. If it did happen, it would end only that page's thread | A `cheerio` release that uses parse5 8 |
| `css-what` | moderate | No. It concerns selectors from users; ours are constants | Same `cheerio` release |
| `drizzle-orm` ([GHSA-gpj5-g38j-94v9](https://github.com/advisories/GHSA-gpj5-g38j-94v9)) | high | No. It concerns table, column and alias names from users; ours are constants. Never pass input to `sql.identifier()`, `sql.raw()` or `.as()` | drizzle-orm 0.45 |
| `zod` ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)) | high | **It did.** A 1 MB list of 500,000 wrong values made a 101 MB answer. Lists in chat requests are now refused on their length first (`boundedArray`) | zod 4 |
