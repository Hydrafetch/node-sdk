import { HydrafetchError, HydrafetchTimeoutError } from './errors.js';
import type {
  CompanyCandidate,
  CompanyData,
  CompanyEnrichQuery,
  CompanyResolveData,
  CompanyResolveHints,
  CompanySearchOptions,
  CompanySearchPage,
  InvestorData,
  InvestorPortfolioPage,
  InvestorPortfolioQuery,
  InvestorSearchOptions,
  InvestorSearchPage,
  Monitor,
  MonitorChanges,
  MonitorCheck,
  MonitorCheckSummary,
  MonitorInput,
  MonitorPage,
  BatchAccepted,
  BatchOptions,
  BrandOptions,
  BrandResult,
  CompanyHiringChanges,
  CrawlOptions,
  ExtractOptions,
  ExtractResult,
  ExtractSchema,
  Format,
  HiringChangesOptions,
  ImagesResult,
  JobResult,
  LogoResult,
  MapOptions,
  MapResult,
  NewsOptions,
  NewsResult,
  OpenJob,
  RateResultInput,
  RateResultResponse,
  ScrapeOptions,
  ScrapeResult,
  ScreenshotOptions,
  ScreenshotResult,
  SearchJobsOptions,
  SearchOptions,
  SearchResult,
  StatusPage,
  StyleguideOptions,
  StyleguideResult,
  WaitOptions,
  ZodLike,
} from './types.js';

const DEFAULT_BASE_URL = 'https://api.hydrafetch.com';
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RETRIES = 2;
const ACCEPTED = 202;
const CALL_JOB_TIMEOUT_MS = 330_000;
const CALL_JOB_POLL_MS = 2_000;

export interface HydrafetchOptions {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetch?: typeof globalThis.fetch;
}

interface Envelope<T> {
  success?: boolean;
  data?: T;
  error?: { code?: string; message?: string; details?: unknown };
  meta?: { requestId?: string };
  jobId?: string;
  poll?: string;
}

interface CallJob {
  jobId: string;
  status: 'running' | 'completed' | 'failed';
  result?: { data?: unknown };
  error?: { code: string; message: string; status: number; details?: unknown };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function newIdempotencyKey(): string {
  const webCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof webCrypto?.randomUUID === 'function') return webCrypto.randomUUID();
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}

const MAX_RETRY_WAIT_S = 30;
const BACKOFF_CAP_MS = 8_000;

function backoffMs(attempt: number): number {
  return Math.floor(Math.random() * Math.min(BACKOFF_CAP_MS, 500 * 2 ** attempt));
}

function dataOf<T>(body: unknown): T {
  return (
    body !== null && typeof body === 'object' && 'data' in body ? (body as { data: T }).data : body
  ) as T;
}

function retryAfterSeconds(header: string | null, details: unknown): number | undefined {
  const fromHeader = header?.trim();
  if (fromHeader && /^\d+$/.test(fromHeader)) return Number(fromHeader);
  if (details && typeof details === 'object') {
    for (const key of ['retryAfterSeconds', 'retryAfter']) {
      const value = (details as Record<string, unknown>)[key];
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
    }
  }
  return undefined;
}

/**
 * Hand the API a JSON Schema, whatever the caller had.
 *
 * Zod is not a dependency and is imported only when a Zod schema is actually passed, so the
 * package still installs with none. Which converter to use is decided by the schema's own version
 * rather than the installed one, because a workspace can hold both.
 */
async function toJsonSchema(schema: ExtractSchema): Promise<Record<string, unknown>> {
  const zodVersion = zodMajorOf(schema);
  if (zodVersion === null) return schema as Record<string, unknown>;

  const converter = await zodConverter(zodVersion);
  let converted: Record<string, unknown>;
  try {
    converted = converter(schema);
  } catch (cause) {
    throw new HydrafetchError({
      code: 'SCHEMA_CONVERSION_FAILED',
      message: `The Zod schema could not be converted: ${(cause as Error)?.message ?? cause}`,
      status: 0,
    });
  }

  // A model that refers to itself has no finite JSON Schema, and Zod describes it with a $ref
  // rather than refusing. Nothing downstream resolves that, so sending it would fail somewhere the
  // caller cannot see. Say it here instead.
  if (JSON.stringify(converted).includes('"$ref":"#')) {
    throw new HydrafetchError({
      code: 'SCHEMA_CONVERSION_FAILED',
      message:
        'The Zod schema refers to itself, so it cannot be expressed as a flat JSON Schema. ' +
        'Flatten the schema or pass JSON Schema directly.',
      status: 0,
    });
  }

  return converted;
}

/**
 * Which Zod wrote this schema, or null if Zod did not.
 *
 * The installed Zod and the Zod that built the schema are separate facts. A workspace can resolve
 * both majors at once, and handing a v3 schema to v4's converter throws from inside Zod with a
 * message about `_zod.def` that tells the caller nothing. The schema carries its own version, so
 * ask it rather than the package.
 */
function zodMajorOf(schema: ExtractSchema): 3 | 4 | null {
  if (typeof schema !== 'object' || schema === null) return null;
  if (typeof (schema as ZodLike).parse !== 'function') return null;
  if ('_zod' in schema) return 4;
  return '_def' in schema ? 3 : null;
}

async function zodConverter(
  version: 3 | 4,
): Promise<(schema: ExtractSchema) => Record<string, unknown>> {
  if (version === 4) {
    // Zod 4 converts its own schemas, so a v4 caller needs nothing else installed.
    const zod = await optionalImport<{ toJSONSchema?: (s: unknown) => Record<string, unknown> }>(
      'zod',
    );
    if (zod && typeof zod.toJSONSchema === 'function') return zod.toJSONSchema;
  }

  // Zod 3 has no converter of its own and is still widely used, so honour the package everyone
  // reaches for rather than refusing a schema we could have converted.
  const legacy = await optionalImport<{
    zodToJsonSchema?: (s: unknown, o?: Record<string, unknown>) => Record<string, unknown>;
  }>('zod-to-json-schema');
  // Reusing one sub-schema twice is ordinary, and by default it is described the second time as a
  // $ref pointing into the first. That indirection does not survive the trip to a model's tool
  // schema, so the second field would come back empty for a reason invisible from the caller's
  // side. Zod 4 already inlines; ask Zod 3 to do the same.
  if (legacy && typeof legacy.zodToJsonSchema === 'function') {
    return (schema) => legacy.zodToJsonSchema!(schema, { $refStrategy: 'none' });
  }

  throw new HydrafetchError({
    code: 'SCHEMA_CONVERSION_FAILED',
    message:
      `A Zod ${version} schema was passed but nothing here can convert it. Use zod 4, which ` +
      'converts its own schemas, or install zod-to-json-schema alongside zod 3, or pass a JSON ' +
      'Schema.',
    status: 0,
  });
}

/** Import a package the caller may not have, without making it a dependency of this one. */
async function optionalImport<T>(name: string): Promise<T | null> {
  try {
    return (await import(/* @vite-ignore */ name)) as T;
  } catch {
    return null;
  }
}

export class Hydrafetch {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private latestRequestId: string | undefined;

  get lastRequestId(): string | undefined {
    return this.latestRequestId;
  }

  constructor(options: HydrafetchOptions | string = {}) {
    const opts = typeof options === 'string' ? { apiKey: options } : options;
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    const apiKey = opts.apiKey ?? env?.HYDRAFETCH_API_KEY;
    if (!apiKey) {
      throw new HydrafetchError({
        code: 'MISSING_API_KEY',
        message:
          'No API key. Pass one to the constructor or set HYDRAFETCH_API_KEY. Copy your key from https://app.hydrafetch.com.',
        status: 401,
      });
    }
    this.apiKey = apiKey;
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new HydrafetchError({
        code: 'NO_FETCH',
        message: 'No global fetch. Use Node 18 or newer, or pass a fetch implementation.',
        status: 500,
      });
    }
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    query?: Record<string, unknown>,
  ): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined || v === null) continue;
      url.searchParams.set(k, String(v));
    }

    let lastError: HydrafetchError | undefined;
    let poll: string | undefined;
    const idempotencyKey = method === 'POST' ? newIdempotencyKey() : undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(url.toString(), {
          method,
          headers: {
            'X-API-Key': this.apiKey,
            'content-type': 'application/json',
            accept: 'application/json',
            ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });

        this.latestRequestId = res.headers.get('x-request-id') ?? this.latestRequestId;
        const text = await res.text();
        let parsed: Envelope<T> | undefined;
        try {
          parsed = text ? (JSON.parse(text) as Envelope<T>) : undefined;
        } catch {
          parsed = undefined;
        }

        if (!res.ok || parsed?.success === false) {
          const err = new HydrafetchError({
            code: parsed?.error?.code ?? `HTTP_${res.status}`,
            message: parsed?.error?.message ?? text.slice(0, 300) ?? res.statusText,
            status: res.status,
            requestId: parsed?.meta?.requestId,
            details: parsed?.error?.details,
            retryAfter: retryAfterSeconds(res.headers.get('retry-after'), parsed?.error?.details),
          });
          const tooLong = err.retryAfter !== undefined && err.retryAfter > MAX_RETRY_WAIT_S;
          if (!err.isRetryable || attempt === this.maxRetries || tooLong) throw err;
          lastError = err;
          await sleep(err.retryAfter !== undefined ? err.retryAfter * 1000 : backoffMs(attempt));
          continue;
        }

        if (res.status === ACCEPTED && parsed?.jobId && parsed.poll) {
          poll = parsed.poll;
          break;
        }
        return dataOf<T>(parsed);
      } catch (error) {
        if (error instanceof HydrafetchError) throw error;
        if ((error as Error)?.name === 'AbortError') {
          throw new HydrafetchTimeoutError(
            `Request to ${path} exceeded ${this.timeoutMs}ms. Raise timeoutMs, or use async job endpoints for long work.`,
          );
        }
        if (attempt === this.maxRetries) throw error;
        await sleep(backoffMs(attempt));
      } finally {
        clearTimeout(timer);
      }
    }
    if (poll) return this.followCallJob<T>(poll);
    throw lastError ?? new HydrafetchError({ code: 'UNKNOWN', message: 'Request failed', status: 500 });
  }

  scrape<const F extends readonly Format[] = ['markdown']>(
    url: string,
    options: ScrapeOptions<F> = {},
  ): Promise<ScrapeResult<F[number]>> {
    return this.request('POST', '/v1/web/scrape', { url, ...options });
  }

  async markdown(url: string, options: Omit<ScrapeOptions, 'formats'> = {}): Promise<string> {
    const page = await this.scrape(url, { ...options, formats: ['markdown'] });
    return page.markdown;
  }

  rateResult(input: RateResultInput): Promise<RateResultResponse> {
    return this.request<RateResultResponse>('POST', '/v1/web/feedback', input);
  }

  map(url: string, options: MapOptions = {}): Promise<MapResult> {
    return this.request<MapResult>('POST', '/v1/web/map', { url, ...options });
  }

  search(query: string, options: SearchOptions = {}): Promise<SearchResult> {
    return this.request<SearchResult>('POST', '/v1/web/search', { query, ...options });
  }

  news(query: string, options: NewsOptions = {}): Promise<NewsResult> {
    return this.request<NewsResult>('POST', '/v1/web/news', { query, ...options });
  }

  searchJobs(query: string, options: SearchJobsOptions = {}): Promise<OpenJob[]> {
    return this.request<OpenJob[]>('POST', '/v1/web/index/jobs/search', { query, ...options });
  }

  hiringChanges(
    domains: string | string[],
    since: string | Date,
    options: HiringChangesOptions = {},
  ): Promise<CompanyHiringChanges[]> {
    return this.request<CompanyHiringChanges[]>('POST', '/v1/web/index/jobs/changes', {
      domains: Array.isArray(domains) ? domains : [domains],
      since: since instanceof Date ? since.toISOString() : since,
      ...options,
    });
  }

  async extract<T = unknown>(
    urls: string | string[],
    options: ExtractOptions = {},
  ): Promise<ExtractResult<T>> {
    const { schema, ...rest } = options;
    return this.request<ExtractResult<T>>('POST', '/v1/web/extract', {
      urls: Array.isArray(urls) ? urls : [urls],
      ...rest,
      ...(schema === undefined ? {} : { schema: await toJsonSchema(schema) }),
    });
  }

  brand(domain: string): Promise<BrandResult | null> {
    return this.request<BrandResult | null>('GET', '/v1/web/brand', undefined, { domain });
  }

  logo(domain: string, options: BrandOptions = {}): Promise<LogoResult | null> {
    return this.request<LogoResult | null>('GET', '/v1/web/brand/logo', undefined, { domain, ...options });
  }

  styleguide(
    domainOrUrl: string,
    options: StyleguideOptions = {},
  ): Promise<StyleguideResult | null> {
    const target = /^https?:\/\//i.test(domainOrUrl) ? { url: domainOrUrl } : { domain: domainOrUrl };
    return this.request<StyleguideResult | null>('GET', '/v1/web/styleguide', undefined, {
      ...target,
      ...options,
    });
  }

  screenshot(url: string, options: ScreenshotOptions = {}): Promise<ScreenshotResult> {
    return this.request<ScreenshotResult>('POST', '/v1/web/screenshot', { url, ...options });
  }

  images(url: string, options: { maxAge?: number } = {}): Promise<ImagesResult> {
    return this.request<ImagesResult>('POST', '/v1/web/images', { url, ...options });
  }

  links(url: string, options: Omit<ScrapeOptions, 'formats'> = {}): Promise<ScrapeResult<'links'>> {
    return this.request<ScrapeResult<'links'>>('POST', '/v1/web/links', { url, ...options });
  }

  async startCrawl(url: string, options: CrawlOptions = {}): Promise<string> {
    const res = await this.request<{ crawlId?: string; id?: string }>('POST', '/v1/web/crawl', {
      url,
      ...options,
    });
    const id = res.crawlId ?? res.id;
    if (!id) {
      throw new HydrafetchError({
        code: 'NO_JOB_ID',
        message: 'Crawl accepted but returned no id.',
        status: 502,
      });
    }
    return id;
  }

  crawlStatus(id: string, page: StatusPage = {}): Promise<JobResult> {
    return this.request<JobResult>('GET', `/v1/web/crawl/${encodeURIComponent(id)}`, undefined, {
      ...page,
    });
  }

  async submitBatch(urls: string[], options: BatchOptions = {}): Promise<BatchAccepted> {
    const res = await this.request<Partial<BatchAccepted> & { id?: string }>('POST', '/v1/web/batch', {
      urls,
      ...options,
    });
    const batchId = res.batchId ?? res.id;
    if (!batchId) {
      throw new HydrafetchError({
        code: 'NO_JOB_ID',
        message: 'Batch accepted but returned no id.',
        status: 502,
      });
    }
    return {
      batchId,
      status: res.status ?? 'queued',
      ...(res.invalidUrls?.length ? { invalidUrls: res.invalidUrls } : {}),
      meta: res.meta ?? { requestId: this.lastRequestId ?? '', creditsUsed: 0 },
    };
  }

  async startBatch(urls: string[], options: BatchOptions = {}): Promise<string> {
    return (await this.submitBatch(urls, options)).batchId;
  }

  batchStatus(id: string, page: StatusPage = {}): Promise<JobResult> {
    return this.request<JobResult>('GET', `/v1/web/batch/${encodeURIComponent(id)}`, undefined, {
      ...page,
    });
  }

  cancelCrawl(id: string): Promise<JobResult> {
    return this.request<JobResult>('DELETE', `/v1/web/crawl/${encodeURIComponent(id)}`);
  }

  cancelBatch(id: string): Promise<JobResult> {
    return this.request<JobResult>('DELETE', `/v1/web/batch/${encodeURIComponent(id)}`);
  }

  crawlAndWait(url: string, options: CrawlOptions = {}, wait: WaitOptions = {}): Promise<JobResult> {
    return this.startCrawl(url, options).then((id) =>
      this.waitForJob((page) => this.crawlStatus(id, page), wait),
    );
  }

  batchAndWait(urls: string[], options: BatchOptions = {}, wait: WaitOptions = {}): Promise<JobResult> {
    return this.startBatch(urls, options).then((id) =>
      this.waitForJob((page) => this.batchStatus(id, page), wait),
    );
  }

  enrichCompany(company: string | CompanyEnrichQuery): Promise<CompanyData | null> {
    const query = typeof company === 'string' ? { domain: company } : company;
    return this.request<CompanyData | null>('GET', '/v1/web/companies/enrich', undefined, {
      ...query,
    });
  }

  searchCompanies(options: CompanySearchOptions = {}): Promise<CompanySearchPage> {
    return this.request<CompanySearchPage>('POST', '/v1/web/companies/search', options);
  }

  searchInvestors(options: InvestorSearchOptions = {}): Promise<InvestorSearchPage> {
    return this.request<InvestorSearchPage>('POST', '/v1/web/investors/search', options);
  }

  getInvestor(id: string): Promise<InvestorData | null> {
    return this.request<InvestorData | null>('GET', `/v1/web/investors/${encodeURIComponent(id)}`);
  }

  investorPortfolio(
    id: string,
    options: InvestorPortfolioQuery = {},
  ): Promise<InvestorPortfolioPage | null> {
    return this.request<InvestorPortfolioPage | null>(
      'GET',
      `/v1/web/investors/${encodeURIComponent(id)}/portfolio`,
      undefined,
      { ...options },
    );
  }

  async resolveCompany(name: string, hints: CompanyResolveHints = {}): Promise<CompanyCandidate[]> {
    const data = await this.request<CompanyResolveData>('POST', '/v1/web/companies/resolve', {
      name,
      ...hints,
    });
    return data.candidates;
  }

  async createMonitor(input: MonitorInput): Promise<Monitor> {
    return this.request<Monitor>('POST', '/v1/web/monitors', input);
  }

  async listMonitors(page: MonitorPage = {}): Promise<Monitor[]> {
    return this.request<Monitor[]>('GET', '/v1/web/monitors', undefined, { ...page });
  }

  async getMonitor(id: string): Promise<Monitor> {
    return this.request<Monitor>('GET', `/v1/web/monitors/${encodeURIComponent(id)}`);
  }

  async updateMonitor(id: string, changes: MonitorChanges): Promise<Monitor> {
    return this.request<Monitor>('PATCH', `/v1/web/monitors/${encodeURIComponent(id)}`, changes);
  }

  async deleteMonitor(id: string): Promise<void> {
    await this.request<void>('DELETE', `/v1/web/monitors/${encodeURIComponent(id)}`);
  }

  async runMonitor(id: string): Promise<MonitorCheckSummary> {
    return this.request<MonitorCheckSummary>(
      'POST',
      `/v1/web/monitors/${encodeURIComponent(id)}/run`,
    );
  }

  async listMonitorChecks(id: string, page: MonitorPage = {}): Promise<MonitorCheckSummary[]> {
    return this.request<MonitorCheckSummary[]>(
      'GET',
      `/v1/web/monitors/${encodeURIComponent(id)}/checks`,
      undefined,
      { ...page },
    );
  }

  async getMonitorCheck(id: string, checkId: string): Promise<MonitorCheck> {
    return this.request<MonitorCheck>(
      'GET',
      `/v1/web/monitors/${encodeURIComponent(id)}/checks/${encodeURIComponent(checkId)}`,
    );
  }

  private async followCallJob<T>(poll: string): Promise<T> {
    const deadline = Date.now() + CALL_JOB_TIMEOUT_MS;
    for (;;) {
      await sleep(CALL_JOB_POLL_MS);
      const job = await this.request<CallJob>('GET', poll);
      if (job.status === 'completed') return dataOf<T>(job.result);
      if (job.status === 'failed') {
        throw new HydrafetchError({
          code: job.error?.code ?? 'JOB_FAILED',
          message: job.error?.message ?? 'The job failed.',
          status: job.error?.status ?? 500,
          requestId: job.jobId,
          details: job.error?.details,
        });
      }
      if (Date.now() + CALL_JOB_POLL_MS > deadline) {
        throw new HydrafetchTimeoutError(
          `Job ${job.jobId} did not finish within ${CALL_JOB_TIMEOUT_MS}ms; poll ${poll} for its result.`,
        );
      }
    }
  }

  private async waitForJob(
    status: (page: StatusPage) => Promise<JobResult>,
    wait: WaitOptions,
  ): Promise<JobResult> {
    const timeoutMs = wait.timeoutMs ?? 300_000;
    const interval = wait.pollIntervalMs ?? 2_000;
    const deadline = Date.now() + timeoutMs;
    const terminal = new Set(['completed', 'failed', 'cancelled']);

    for (;;) {
      const job = await status({ limit: 0 });
      wait.onProgress?.(job);
      if (terminal.has(String(job.status))) return this.everyPage(status);
      if (Date.now() + interval > deadline) {
        throw new HydrafetchTimeoutError(
          `Job did not finish within ${timeoutMs}ms. It is still running server-side; poll its status directly, or pass a webhook.`,
        );
      }
      await sleep(interval);
    }
  }

  private async everyPage(status: (page: StatusPage) => Promise<JobResult>): Promise<JobResult> {
    const pages: JobResult['pages'] = [];
    let offset = 0;
    for (;;) {
      const job = await status({ offset });
      pages.push(...(job.pages ?? []));
      const following = job.nextOffset;
      if (typeof following !== 'number' || following <= offset) {
        return { ...job, pages, offset: 0, nextOffset: null };
      }
      offset = following;
    }
  }
}
