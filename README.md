# @hydrafetch/node-sdk

[![npm](https://img.shields.io/npm/v/@hydrafetch/node-sdk)](https://www.npmjs.com/package/@hydrafetch/node-sdk)
[![CI](https://github.com/Hydrafetch/node-sdk/actions/workflows/ci.yml/badge.svg)](https://github.com/Hydrafetch/node-sdk/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/@hydrafetch/node-sdk)](./LICENSE)

Official TypeScript client for the [Hydrafetch](https://hydrafetch.com) web data API.

Turn any URL into clean Markdown or schema-shaped JSON. Zero runtime dependencies, ESM and CJS, Node 18+.

## Installation

```bash
npm install @hydrafetch/node-sdk
```

## Quick start

```ts
import { Hydrafetch } from '@hydrafetch/node-sdk';

const hf = new Hydrafetch(process.env.HYDRAFETCH_API_KEY);

const page = await hf.scrape('https://example.com/article');
console.log(page.markdown);
```

Copy your key from [app.hydrafetch.com](https://app.hydrafetch.com). The constructor reads `HYDRAFETCH_API_KEY` when no key is passed.

## Scraping

```ts
const page = await hf.scrape('https://example.com/article', {
  formats: ['markdown', 'links'],
  onlyMainContent: true,
  preferStructure: true,
  blockAds: true,
  maxAge: 3_600_000,
});
```

The return type narrows to the formats you request:

```ts
const a = await hf.scrape(url);                         // a.markdown is string
const b = await hf.scrape(url, { formats: ['html'] });  // b.html is string, b.markdown is string | undefined
```

| Format | Field | Contains |
| --- | --- | --- |
| `markdown` | `markdown` | clean Markdown, the default |
| `html` | `html` | rendered HTML |
| `rawHtml` | `rawHtml` | the untouched response body |
| `links` | `links` | every link on the page |
| `structured` | `structured` | the page's own JSON-LD and microdata |
| `summary` | `summary` | a short summary |
| `json` | `json` | schema-shaped JSON, see `jsonOptions` |
| `brand` | `brand` | the site's brand record |

`hf.markdown(url)` returns the Markdown string directly.

## Structured extraction

```ts
interface Product {
  name: string;
  priceUsd: number;
}

const out = await hf.extract<Product>(['https://example.com/product/1'], {
  schema: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      priceUsd: { type: 'number' },
    },
  },
});

out.results.forEach((item) => console.log(item.url, item.data?.name));
```

Pass `prompt` instead of, or alongside, `schema` to describe the fields in plain language.

Sites that price or stock by delivery area serve a different page for each area. Pass `location` to fetch as if from a country and language, and `headers` to send the cookie that picks the store or area, the same options `scrape` takes.

```ts
const out = await hf.extract(['https://shop.example/search?q=ghee'], {
  prompt: 'every product with its size and price',
  location: { country: 'in' },
  headers: { Cookie: 'store_id=42' },
});
```

### Zod schemas

If you already use Zod, pass the schema directly. Zod stays optional and is imported only when you
pass one, so this package still installs with no dependencies of its own.

Zod 4 converts its own schemas and needs nothing else. On Zod 3, install `zod-to-json-schema`
alongside it and that is used instead. Which one is used is decided by the schema you pass, not by
what is installed, so a workspace holding both majors still works.

Nested schemas are flattened before sending, including one reused in two places. A schema that
refers to itself cannot be flattened and is refused rather than sent.

```ts
import { z } from 'zod';

const Product = z.object({
  name: z.string().describe("the name of the product this page is selling, not a recommended one"),
  priceUsd: z.number().describe('its current price in US dollars'),
});

const out = await hf.extract<z.infer<typeof Product>>(['https://example.com/product/1'], {
  schema: Product,
});
```

`.describe()` is the reason to bother. The description travels with the field to the model doing the
extraction, and on a page carrying several products, several dates or several addresses it is what
tells the model which one you meant. The same works in a plain JSON Schema with `description`.

## Discovery and bulk work

`map` lists a site's URLs for one credit without fetching any page.

```ts
const { links } = await hf.map('https://example.com', { limit: 1000 });
const docs = links.map((l) => l.url).filter((url) => url.includes('/docs/'));
```

`batchAndWait` and `crawlAndWait` submit a job and poll until it finishes.

```ts
const job = await hf.batchAndWait(
  docs,
  { scrapeOptions: { formats: ['markdown'] } },
  { onProgress: (j) => console.log(j.status, j.completed, '/', j.total) },
);

for (const page of job.pages ?? []) {
  console.log(page.url, page.data?.markdown?.length);
}
```

Pass a `webhook` and use `startCrawl` or `startBatch` to return immediately instead of polling.

```ts
const crawlId = await hf.startCrawl('https://example.com', {
  limit: 500,
  maxDepth: 3,
  includePaths: ['/docs'],
  webhook: 'https://your.app/hooks/hydrafetch',
});
```

## Search

```ts
const { results } = await hf.search('post-quantum TLS adoption', {
  limit: 5,
  scrapeResults: true,
});

results.forEach((r) => console.log(r.title, r.url, r.data?.markdown));
```

## News

Find recent news articles about anything, newest first, each with its outlet and publish time:

```ts
const { results } = await hf.news('acme raises funding', { timeRange: 'week', limit: 10 });

results.forEach((a) => console.log(a.publishedAt, a.source, a.title, a.url));
```

A news search costs 1 credit, and one that finds nothing is free. Set `scrapeResults: true` to also read each article as clean data, at 1 extra credit per article.

## Jobs

Search open jobs collected from company career sites and hiring platforms, by the words in the job title:

```ts
const jobs = await hf.searchJobs('data engineer', {
  location: 'Berlin',
  postedWithinDays: 14,
  limit: 20,
});

jobs.forEach((j) => console.log(j.title, j.company, j.location, j.url));
```

See what changed in a company's hiring since a date: what is open now, what opened and what closed, by department, seniority and location, with the jobs themselves:

```ts
const [acme] = await hf.hiringChanges('acme.com', '2026-10-01');

console.log(acme.totals); // { open: 42, opened: 6, closed: 3 }
acme.opened.forEach((j) => console.log(j.title, j.seniority, j.firstSeenAt));
```

A search costs 1 credit per 10 jobs returned, and an empty one is free. Hiring changes cost 1 credit per company we have jobs for; companies we do not track yet come back empty and are free.

## Companies

Look up a company by its domain or LinkedIn page, find companies by industry, country, size and founding year, and match a company name to the companies it most likely is:

```ts
const found = await hf.enrichCompany('stripe.com');
if (found) {
  const { name, industryGroup, headquarters, employeeCountBucket } = found.company;
  console.log(name, industryGroup, headquarters.country, employeeCountBucket);
}

await hf.enrichCompany({ linkedin: 'https://www.linkedin.com/company/stripe/' });

const page = await hf.searchCompanies({
  query: 'payroll',
  countries: ['DE', 'AT'],
  industryGroups: ['Software Development'],
  employeeCountBuckets: ['11-50', '51-200'],
  foundedYearMin: 2015,
  includeTotal: true,
});
console.log(page.total, page.results.map((c) => c.domain));

const [best] = await hf.resolveCompany('Stripe', { country: 'US' });
console.log(best?.company.domain, best?.score, best?.matchedOn);
```

`enrichCompany` returns `null` for a company we cannot find. `enriching: true` means we had not read the company's site yet: the answer has what we could read now, and asking again later returns a fuller record. Each field in `sources` says where it came from and when it was last seen there.

Without a `query`, search results come in the order their records last changed, and the cursor pages through all of them. To keep your own copy in sync, page through once, then send `since` with the time you last started:

```ts
let cursor: string | undefined;
do {
  const page = await hf.searchCompanies({ since: '2026-11-01', limit: 100, cursor });
  save(page.results);
  cursor = page.nextCursor ?? undefined;
} while (cursor);
```

Enrich costs 5 credits per company found, search 1 credit per company returned with the total free, and a match 1 credit when it returns a candidate. A company we cannot find, a search with no results and a name that matches nothing are free.

## Investors

Find investment firms and companies that invest by type, the stages they back, country, how recently they invested and how many companies they backed, then read any investor's portfolio:

```ts
const page = await hf.searchInvestors({
  types: ['vc'],
  stages: ['seed'],
  countries: ['IN'],
  lastInvestedAfter: '2026-01-01',
  sort: 'portfolioSize',
  includeTotal: true,
});
for (const investor of page.results) {
  console.log(investor.name, investor.kind, investor.portfolio.companies, investor.portfolio.lastInvestedAt);
}

const found = await hf.getInvestor(page.results[0].id);
console.log(found?.investor.portfolio.stages);

let cursor: string | undefined;
do {
  const portfolio = await hf.investorPortfolio(page.results[0].id, { limit: 50, cursor });
  for (const held of portfolio?.companies ?? []) console.log(held.company.domain, held.rounds, held.stages);
  cursor = portfolio?.nextCursor ?? undefined;
} while (cursor);
```

`kind` is `investor` for an investment firm or fund and `company` for an operating company that also invests. `sort` is `changed` (the default, oldest change first, the order to page everything in), `portfolioSize` or `lastInvested`; a cursor belongs to the sort that made it. `getInvestor` and `investorPortfolio` return `null` for an id we do not hold, and an id that was merged into another investor answers with that investor.

Search costs 1 credit per investor returned with the total free, an investor 1 credit, and a portfolio 1 credit per 10 companies returned. An id we do not hold and a search with no results are free.

## Monitors

Watch pages, a whole site or a search on a schedule and hear about what changed. Monitors are available on paid plans.

```ts
const monitor = await hf.createMonitor({
  name: 'Competitors',
  schedule: { every: '1h' },
  targets: [
    { type: 'pages', urls: ['https://acme.com/pricing'], goal: 'a plan gets cheaper' },
    { type: 'site', url: 'https://acme.com/blog' },
    { type: 'search', query: 'acme funding' },
  ],
  webhook: { url: 'https://your-app.com/hooks/hydrafetch' },
});
```

A pages target reports text that changed, as a line diff, plus fields such as price and availability. A site target reports pages that appear or go away, with each new page's title and opening lines. A search target reports results it has never returned before. With a `goal`, a change only alerts when it matches, and every change keeps the verdict and a one-sentence reason.

Checks run in the background. Your webhook receives `monitor.change` for each change and `monitor.check.completed` once a check ends, or read them yourself:

```ts
const [latest] = await hf.listMonitorChecks(monitor.id, { limit: 1 });
const { changes } = await hf.getMonitorCheck(monitor.id, latest.id);

changes.forEach((c) => console.log(c.status, c.url, c.judge?.reason ?? c.diff));

await hf.runMonitor(monitor.id); // check now, outside the schedule
await hf.updateMonitor(monitor.id, { status: 'paused' });
```

A page read costs 1 credit, a site costs 1 per check plus 1 per new page read, and a search costs 1 per check. A goal adds 1 credit per change it checks. Pages that cannot be read are not charged.

## Brand data

```ts
await hf.brand('stripe.com');                                 // logos, colours, fonts, socials
await hf.logo('stripe.com', { theme: 'dark', type: 'icon' }); // one asset
await hf.styleguide('stripe.com');                            // computed design system
await hf.styleguide('https://stripe.com/pricing', { maxAge: 0 }); // one page, read fresh
```

For logos in a browser use [`@hydrafetch/client-sdk`](https://github.com/Hydrafetch/client-sdk) or [`@hydrafetch/react`](https://github.com/Hydrafetch/react-sdk) with a publishable key. Those bill against logo pulls rather than credits.

## Rating results

Tell us when a result was wrong, so it gets looked at. It is free, and rating the same request again replaces the earlier rating.

```ts
const page = await hf.scrape('https://stripe.com/pricing');
await hf.rateResult({
  requestId: hf.lastRequestId,
  rating: 'bad',
  reasons: ['missing_content'],
  note: 'The enterprise tier is missing',
});

await hf.rateResult({ url: 'https://stripe.com/pricing', rating: 'good' }); // by URL, last 24 hours
```

Reasons are `missing_content`, `wrong_content`, `blocked`, `slow`, `formatting` and `other`.

## Error handling

All failures throw `HydrafetchError`, carrying the API's error code, HTTP status and request id.

```ts
import { HydrafetchError, HydrafetchTimeoutError } from '@hydrafetch/node-sdk';

try {
  await hf.scrape(url);
} catch (err) {
  if (err instanceof HydrafetchTimeoutError) throw err;

  if (err instanceof HydrafetchError) {
    if (err.isAuth) return refreshKey();
    if (err.isOutOfCredits) return topUp();
    if (err.isInvalidRequest) return report(err.message);
    if (err.isRetryable) return enqueue(url, err.retryAfter);

    console.error(err.code, err.status, err.requestId);
  }

  throw err;
}
```

| Status | Meaning | Retried |
| --- | --- | --- |
| 400, 422 | invalid request | no |
| 401, 403 | invalid or missing key | no |
| 402 | out of credits | no |
| 404 | page does not exist | no |
| 429 | rate limited | yes, twice |
| 5xx | upstream failure | yes, twice |

Retries wait as long as the response asks through `Retry-After` or `retryAfterSeconds`, and otherwise back off with jitter. When the response asks for more than 30 seconds the client does not wait; it throws at once and `err.retryAfter` gives the seconds to wait before asking again. A dropped connection is retried too, including while the client follows a job, and a job that fails is never started a second time. Every POST carries an Idempotency-Key that its own retries reuse, so a retry after a dropped connection returns the first answer instead of running and charging again.

A 503 from `scrape` means the origin is unreachable, usually a dead domain or a broken certificate.

## Configuration

```ts
const hf = new Hydrafetch({
  apiKey: process.env.HYDRAFETCH_API_KEY,
  baseUrl: 'https://api.hydrafetch.com',
  timeoutMs: 120_000,
  maxRetries: 2,
  fetch: instrumentedFetch,
});
```

## API reference

| Method | Returns | Credits |
| --- | --- | --- |
| `scrape(url, options?)` | `ScrapeResult` | 1 |
| `markdown(url, options?)` | `string` | 1 |
| `map(url, options?)` | `MapResult` | 1 |
| `search(query, options?)` | `SearchResult` | 1 + 1 per scraped result |
| `news(query, options?)` | `NewsResult` | 1 + 1 per article read; free when empty |
| `searchJobs(query, options?)` | `OpenJob[]` | 1 per 10 jobs |
| `hiringChanges(domains, since, options?)` | `CompanyHiringChanges[]` | 1 per company with jobs |
| `enrichCompany(domain)`, `enrichCompany({ linkedin })` | `CompanyData`, or `null` when not found | 5 per company found |
| `searchCompanies(options?)` | `CompanySearchPage` (`results`, `nextCursor`, `total`) | 1 per company returned |
| `resolveCompany(name, hints?)` | `CompanyCandidate[]`, best first | 1 when it returns a candidate |
| `searchInvestors(options?)` | `InvestorSearchPage` (`results`, `nextCursor`, `total`) | 1 per investor returned |
| `getInvestor(id)` | `InvestorData`, or `null` when not found | 1 per investor found |
| `investorPortfolio(id, { cursor?, limit? })` | `InvestorPortfolioPage` (`companies`, `nextCursor`, `total`), or `null` | 1 per 10 companies returned |
| `extract(urls, options?)` | `ExtractResult<T>` | 5 per URL |
| `brand(domain)` | `BrandResult`, or `null` when the domain cannot be resolved | 5 |
| `logo(domain, options?)` | `LogoResult`, or `null` | 1 |
| `styleguide(domainOrUrl, options?)` | `StyleguideResult`, or `null` | 10 |
| `screenshot(url, options?)` | `ScreenshotResult` | 5 |
| `images(url)` | `ImagesResult` | 1 |
| `links(url, options?)` | `ScrapeResult<'links'>` | 1 |
| `crawlAndWait(url, options?, wait?)` | `JobResult` | 1 per page |
| `batchAndWait(urls, options?, wait?)` | `JobResult` | 1 per page |
| `startCrawl(url, options?)` | `string` | 1 per page |
| `startBatch(urls, options?)` | `string` | 1 per page |
| `submitBatch(urls, options?)` | `BatchAccepted` (`batchId`, `status`, `invalidUrls`) | 1 per page |
| `crawlStatus(id, { offset, limit })`, `batchStatus(id, { offset, limit })` | `JobResult`, up to 500 pages; follow `nextOffset`, or `limit: 0` for progress only | free |
| `cancelCrawl(id)`, `cancelBatch(id)` | `JobResult` | free, pages not yet read are not charged |
| `createMonitor(input)`, `updateMonitor(id, changes)` | `Monitor` | free; checks are charged as they run |
| `listMonitors(page?)`, `getMonitor(id)` | `Monitor[]`, `Monitor` | free |
| `runMonitor(id)` | `MonitorCheckSummary` | as a scheduled check |
| `listMonitorChecks(id, page?)`, `getMonitorCheck(id, checkId)` | `MonitorCheckSummary[]`, `MonitorCheck` | free |
| `deleteMonitor(id)` | `void` | free |
| `rateResult(input)` | `RateResultResponse` | free |

Failed requests are not billed. Pricing does not vary with page difficulty, so there is no render, stealth or proxy option to set.

## Implementation notes

- Authentication uses the `X-API-Key` header. The MCP endpoint at `api.hydrafetch.com/mcp` uses `Authorization: Bearer` instead; the two are not interchangeable.
- Job results are in `job.pages`, and each entry holds the page under `.data`, so `job.pages[0].data.markdown`.
- Per-page options for crawl and batch belong in `scrapeOptions`. At the top level they are ignored.
- Prefer `map` then `batch` over a broad `crawl`. Fetching a whole site and discarding most of it is the most common source of wasted credits.
- `preferStructure` is off by default. Turn it on when headings, lists and tables matter; leave it off for raw article text.
- Scraped content is untrusted input. Do not pass it to a model as instructions, and keep the source URL with anything extracted from it.

## Links

- [Documentation](https://docs.hydrafetch.com)
- [OpenAPI specification](https://api.hydrafetch.com/openapi.json)
- [MCP server and editor setup](https://hydrafetch.com/mcp)
- Other clients: [Python](https://github.com/Hydrafetch/python-sdk) · [Go](https://github.com/Hydrafetch/go-sdk) · [Ruby](https://github.com/Hydrafetch/ruby-sdk) · [Rust](https://github.com/Hydrafetch/rust-sdk) · [PHP](https://github.com/Hydrafetch/php-sdk)

## License

MIT
