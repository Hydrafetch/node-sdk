import { type MockedFunction, describe, expect, it, vi } from 'vitest';
import { Hydrafetch, HydrafetchError, HydrafetchTimeoutError } from '../src/index.js';

type FetchMock = MockedFunction<typeof globalThis.fetch>;

function mockFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): FetchMock {
  return vi.fn(async (input: URL | RequestInfo, init?: RequestInit) =>
    handler(String(input), (init ?? {}) as RequestInit),
  ) as FetchMock;
}

function callAt(f: FetchMock, i = 0): { url: string; init: RequestInit } {
  const call = f.mock.calls[i];
  if (!call) throw new Error(`no fetch call at index ${i}`);
  return { url: String(call[0]), init: (call[1] ?? {}) as RequestInit };
}

function headersOf(f: FetchMock, i = 0): Record<string, string> {
  return (callAt(f, i).init.headers ?? {}) as Record<string, string>;
}

function bodyOf(f: FetchMock, i = 0): Record<string, unknown> {
  const raw = callAt(f, i).init.body;
  return raw ? (JSON.parse(String(raw)) as Record<string, unknown>) : {};
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function clientWith(fetchImpl: typeof globalThis.fetch, overrides = {}) {
  return new Hydrafetch({ apiKey: 'hf_test', fetch: fetchImpl, maxRetries: 0, ...overrides });
}

describe('auth', () => {
  it('sends the key as X-API-Key and never as a bearer token', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ success: true, data: { url: 'u' } }));
    await clientWith(fetchImpl).scrape('https://example.com');

    const headers = headersOf(fetchImpl);
    expect(headers['X-API-Key']).toBe('hf_test');
    expect(headers.Authorization).toBeUndefined();
  });

  it('refuses to construct without a key rather than failing at the first call', () => {
    expect(() => new Hydrafetch({ apiKey: '', fetch: (() => {}) as never })).toThrow(HydrafetchError);
  });
});

describe('request shaping', () => {
  it('unwraps the data envelope', async () => {
    const fetchImpl = mockFetch(() =>
      jsonResponse({ success: true, data: { markdown: '# hi' }, meta: { requestId: 'r1' } }),
    );
    const out = await clientWith(fetchImpl).scrape('https://example.com');
    expect(out.markdown).toBe('# hi');
  });

  it('puts scrape options in the body alongside the url', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ success: true, data: {} }));
    await clientWith(fetchImpl).scrape('https://example.com', {
      formats: ['markdown', 'links'],
      preferStructure: true,
    });
    const body = bodyOf(fetchImpl);
    expect(body).toEqual({
      url: 'https://example.com',
      formats: ['markdown', 'links'],
      preferStructure: true,
    });
  });

  it('accepts the images format and types the page images', async () => {
    const images = [{ src: 'https://example.com/a.png', alt: 'a', width: 10, height: 20 }];
    const fetchImpl = mockFetch(() => jsonResponse({ success: true, data: { images } }));
    const page = await clientWith(fetchImpl).scrape('https://example.com', { formats: ['images'] });
    expect(bodyOf(fetchImpl).formats).toEqual(['images']);
    expect(page.images[0]?.src).toBe('https://example.com/a.png');
  });

  it('wraps a single extract url into an array', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ success: true, data: {} }));
    await clientWith(fetchImpl).extract('https://example.com', { prompt: 'price' });
    const body = bodyOf(fetchImpl);
    expect(body.urls).toEqual(['https://example.com']);
  });

  it('fetches extract pages with the caller location and headers', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ success: true, data: {} }));
    await clientWith(fetchImpl).extract('https://shop.example/s?q=ghee', {
      prompt: 'products and prices',
      location: { country: 'in', languages: ['en-IN'] },
      headers: { Cookie: 'store_id=42' },
    });
    const body = bodyOf(fetchImpl);
    expect(body.location).toEqual({ country: 'in', languages: ['en-IN'] });
    expect(body.headers).toEqual({ Cookie: 'store_id=42' });
  });

  it('sends GET query parameters rather than a body for brand lookups', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ success: true, data: {} }));
    await clientWith(fetchImpl).brand('stripe.com');
    const { url, init } = callAt(fetchImpl);
    expect(url).toContain('/v1/web/brand?');
    expect(url).toContain('domain=stripe.com');
    expect(url).not.toContain('include=');
    expect(init.body).toBeUndefined();
  });

  it('asks for the styleguide with a single include value and a maxAge', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ success: true, data: { styleguide: null } }));
    await clientWith(fetchImpl).brand('stripe.com', { include: ['styleguide'], maxAge: 0 });
    const params = new URL(callAt(fetchImpl).url).searchParams;
    expect(params.getAll('include')).toEqual(['styleguide']);
    expect(params.get('maxAge')).toBe('0');
    expect(params.get('domain')).toBe('stripe.com');
  });

  it('sends an array query parameter as repeated keys', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ success: true, data: {} }));
    await clientWith(fetchImpl).brand('stripe.com', { include: ['styleguide', 'styleguide'] });
    expect(new URL(callAt(fetchImpl).url).searchParams.getAll('include')).toEqual(['styleguide', 'styleguide']);
  });
});

describe('errors', () => {
  it('surfaces code, status and requestId from the error envelope', async () => {
    const fetchImpl = mockFetch(() =>
      jsonResponse(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid API key' }, meta: { requestId: 'abc' } },
        401,
      ),
    );
    await expect(clientWith(fetchImpl).scrape('https://example.com')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      status: 401,
      requestId: 'abc',
    });
  });

  it('classifies statuses so callers do not have to memorise them', async () => {
    const cases: Array<[number, 'isAuth' | 'isOutOfCredits' | 'isInvalidRequest' | 'isRetryable']> = [
      [401, 'isAuth'],
      [402, 'isOutOfCredits'],
      [422, 'isInvalidRequest'],
      [429, 'isRetryable'],
      [503, 'isRetryable'],
    ];
    for (const [status, flag] of cases) {
      const fetchImpl = mockFetch(() => jsonResponse({ success: false, error: { message: 'x' } }, status));
      const err = await clientWith(fetchImpl)
        .scrape('https://example.com')
        .catch((e: HydrafetchError) => e);
      expect((err as HydrafetchError)[flag], `status ${status} -> ${flag}`).toBe(true);
    }
  });

  it('does not retry a validation failure, which would just spend another request', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ success: false, error: { message: 'bad url' } }, 422));
    await expect(
      new Hydrafetch({ apiKey: 'hf_test', fetch: fetchImpl, maxRetries: 3 }).scrape('nope'),
    ).rejects.toBeInstanceOf(HydrafetchError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('retries a 503 and returns the eventual success', async () => {
    let n = 0;
    const fetchImpl = mockFetch(() => {
      n += 1;
      return n < 3
        ? jsonResponse({ success: false, error: { message: 'upstream' } }, 503)
        : jsonResponse({ success: true, data: { markdown: 'ok' } });
    });
    const out = await new Hydrafetch({ apiKey: 'hf_test', fetch: fetchImpl, maxRetries: 3 }).scrape(
      'https://example.com',
    );
    expect(out.markdown).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});

describe('jobs', () => {
  it('says which URLs a batch skipped as malformed', async () => {
    const fetchImpl = mockFetch(() =>
      jsonResponse(
        {
          batchId: 'b_1',
          status: 'queued',
          invalidUrls: ['htps//a'],
          meta: { requestId: 'r_1', creditsUsed: 0 },
        },
        201,
      ),
    );
    const accepted = await clientWith(fetchImpl).submitBatch(['https://a.example', 'htps//a']);
    expect(accepted).toEqual({
      batchId: 'b_1',
      status: 'queued',
      invalidUrls: ['htps//a'],
      meta: { requestId: 'r_1', creditsUsed: 0 },
    });
  });

  it('cancels a crawl or a batch with a DELETE on its id', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ success: true, data: { status: 'cancelled' } }));
    const client = clientWith(fetchImpl);
    const crawl = await client.cancelCrawl('c 1');
    const batch = await client.cancelBatch('b_1');
    expect([crawl.status, batch.status]).toEqual(['cancelled', 'cancelled']);
    expect([callAt(fetchImpl, 0), callAt(fetchImpl, 1)].map((c) => [c.init.method, c.url])).toEqual([
      ['DELETE', 'https://api.hydrafetch.com/v1/web/crawl/c%201'],
      ['DELETE', 'https://api.hydrafetch.com/v1/web/batch/b_1'],
    ]);
  });

  it('reads batchId from the top level, not from data', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ batchId: 'b_1', status: 'pending' }, 201));
    const id = await clientWith(fetchImpl).startBatch(['https://a.example']);
    expect(id).toBe('b_1');
  });

  it('nests per-page options under scrapeOptions, where the API expects them', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ batchId: 'b_1' }, 201));
    await clientWith(fetchImpl).startBatch(['https://a.example'], {
      scrapeOptions: { formats: ['markdown'] },
    });
    const body = bodyOf(fetchImpl);
    expect(body.scrapeOptions).toEqual({ formats: ['markdown'] });
    expect(body.formats).toBeUndefined();
  });

  it('polls progress only, then collects every page of the finished job', async () => {
    const statuses = ['pending', 'running', 'completed'];
    const pagesAt: Record<string, [string[], number | null]> = { '0': [['a', 'b'], 2], '2': [['c'], null] };
    const reads: URLSearchParams[] = [];
    let i = 0;
    const fetchImpl = mockFetch((url) => {
      if (!url.includes('/batch/')) return jsonResponse({ batchId: 'b_1' }, 201);
      const query = new URL(url).searchParams;
      reads.push(query);
      if (query.get('limit') === '0') {
        return jsonResponse({ success: true, data: { status: statuses[i++] ?? 'completed', pages: [] } });
      }
      const [pages, nextOffset] = pagesAt[query.get('offset') ?? '0'] ?? [[], null];
      return jsonResponse({ success: true, data: { status: 'completed', pages, nextOffset } });
    });
    const seen: string[] = [];
    const job = await clientWith(fetchImpl).batchAndWait(
      ['https://a.example'],
      {},
      { pollIntervalMs: 1, onProgress: (j) => seen.push(String(j.status)) },
    );
    expect(job.pages).toEqual(['a', 'b', 'c']);
    expect(job.nextOffset).toBeNull();
    expect(seen).toEqual(['pending', 'running', 'completed']);
    expect(reads.slice(0, 3).map((q) => q.get('limit'))).toEqual(['0', '0', '0']);
    expect(reads.slice(3).map((q) => q.get('offset'))).toEqual(['0', '2']);
  });

  it('times out rather than polling forever', async () => {
    const fetchImpl = mockFetch((url) =>
      url.includes('/batch/')
        ? jsonResponse({ success: true, data: { status: 'running' } })
        : jsonResponse({ batchId: 'b_1' }, 201),
    );
    await expect(
      clientWith(fetchImpl).batchAndWait(['https://a.example'], {}, { timeoutMs: 5, pollIntervalMs: 1 }),
    ).rejects.toBeInstanceOf(HydrafetchTimeoutError);
  });
});

describe('extract schemas', () => {
  // Zod is not a dependency and is imported only when someone actually passes a Zod schema. The
  // reason to pass one is `.describe()`: a field description reaches the model doing the
  // extraction, and on a page carrying several products it is what says which one you meant.
  it('sends a plain JSON Schema through untouched', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ success: true, data: [] }));
    const schema = {
      type: 'object',
      properties: { price: { type: 'string', description: "the price of this page's product" } },
    };

    await clientWith(fetchImpl).extract('https://example.com', { schema });

    expect(bodyOf(fetchImpl).schema).toEqual(schema);
  });

  it('keeps descriptions when converting a zod schema', async () => {
    const zod = await import('zod').catch(() => null);
    if (!zod) return; // optional peer, nothing to assert when absent
    const fetchImpl = mockFetch(() => jsonResponse({ success: true, data: [] }));
    const schema = zod.z.object({
      price: zod.z.string().describe("the price of this page's product"),
    });

    await clientWith(fetchImpl).extract('https://example.com', { schema });

    const sent = bodyOf(fetchImpl).schema as {
      type: string;
      properties: { price: { description: string } };
    };
    expect(sent.type).toBe('object');
    expect(sent.properties.price.description).toBe("the price of this page's product");
  });

  it('inlines a sub-schema used twice rather than pointing at the first one', async () => {
    const zod = await import('zod').catch(() => null);
    if (!zod) return;
    const fetchImpl = mockFetch(() => jsonResponse({ success: true, data: [] }));
    const address = zod.z.object({ city: zod.z.string() });

    await clientWith(fetchImpl).extract('https://example.com', {
      schema: zod.z.object({ home: address, work: address }),
    });

    expect(JSON.stringify(bodyOf(fetchImpl).schema)).not.toContain('$ref');
  });

  it('refuses a self-referential schema instead of sending an unresolvable ref', async () => {
    const zod = await import('zod').catch(() => null);
    if (!zod) return;
    const fetchImpl = mockFetch(() => jsonResponse({ success: true, data: [] }));
    const node: unknown = zod.z.object({
      child: zod.z.lazy(() => node as never).optional(),
    });

    await expect(
      clientWith(fetchImpl).extract("https://example.com", { schema: node as never }),
    ).rejects.toMatchObject({ code: 'SCHEMA_CONVERSION_FAILED' });
  });

  it('omits schema entirely when none was given', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ success: true, data: [] }));
    await clientWith(fetchImpl).extract('https://example.com', {});
    expect(bodyOf(fetchImpl)).not.toHaveProperty('schema');
  });
});

describe('rateResult', () => {
  it('posts a rating for the last request and keeps that request id', async () => {
    const f = mockFetch((url) =>
      url.endsWith('/v1/web/feedback')
        ? jsonResponse({ success: true, data: { id: 'f1', requestId: 'r1', rating: 'bad' } })
        : new Response(JSON.stringify({ success: true, data: { url: 'https://a.com', markdown: '' } }), {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-request-id': 'r1' },
          }),
    );
    const client = clientWith(f);
    await client.scrape('https://a.com');
    expect(client.lastRequestId).toBe('r1');

    const out = await client.rateResult({
      requestId: client.lastRequestId,
      rating: 'bad',
      reasons: ['missing_content'],
      note: 'pricing table missing',
    });

    expect(out).toEqual({ id: 'f1', requestId: 'r1', rating: 'bad' });
    expect(callAt(f, 1).url).toBe('https://api.hydrafetch.com/v1/web/feedback');
    expect(callAt(f, 1).init.method).toBe('POST');
    expect(bodyOf(f, 1)).toEqual({
      requestId: 'r1',
      rating: 'bad',
      reasons: ['missing_content'],
      note: 'pricing table missing',
    });
  });

  it('can rate by the URL that was read', async () => {
    const f = mockFetch(() => jsonResponse({ success: true, data: { id: 'f2', requestId: 'r2', rating: 'good' } }));
    await clientWith(f).rateResult({ url: 'https://a.com', rating: 'good' });
    expect(bodyOf(f)).toEqual({ url: 'https://a.com', rating: 'good' });
  });
});

describe('jobs index', () => {
  it('searches open jobs and returns the list', async () => {
    const job = { title: 'Data Engineer', domain: 'acme.com', board: 'greenhouse' };
    const f = mockFetch(() => jsonResponse({ success: true, data: [job] }));
    const jobs = await clientWith(f).searchJobs('data engineer', { location: 'Berlin', limit: 20 });
    expect(jobs).toEqual([job]);
    expect(callAt(f).url).toBe('https://api.hydrafetch.com/v1/web/index/jobs/search');
    expect(bodyOf(f)).toEqual({ query: 'data engineer', location: 'Berlin', limit: 20 });
  });

  it('asks for hiring changes with one domain or many, and a Date or a string', async () => {
    const f = mockFetch(() => jsonResponse({ success: true, data: [] }));
    const client = clientWith(f);
    await client.hiringChanges('stripe.com', new Date('2026-10-01T00:00:00Z'));
    expect(callAt(f).url).toBe('https://api.hydrafetch.com/v1/web/index/jobs/changes');
    expect(bodyOf(f)).toEqual({ domains: ['stripe.com'], since: '2026-10-01T00:00:00.000Z' });

    await client.hiringChanges(['a.com', 'b.com'], '2026-10-01', { includeDescriptions: true });
    expect(bodyOf(f, 1)).toEqual({
      domains: ['a.com', 'b.com'],
      since: '2026-10-01',
      includeDescriptions: true,
    });
  });
});

describe('news', () => {
  it('searches the news with a window and returns the articles', async () => {
    const article = { title: 'Acme raises $10M', url: 'https://example.com/a', publishedAt: '2026-11-04T10:00:00Z' };
    const f = mockFetch(() =>
      jsonResponse({ success: true, data: { query: 'acme raises', status: 'ok', results: [article] } }),
    );
    const out = await clientWith(f).news('acme raises', { timeRange: 'day', limit: 5 });
    expect(out.results).toEqual([article]);
    expect(callAt(f).url).toBe('https://api.hydrafetch.com/v1/web/news');
    expect(bodyOf(f)).toEqual({ query: 'acme raises', timeRange: 'day', limit: 5 });
  });
});

describe('map', () => {
  it('returns each link with its lastmod', async () => {
    const links = [
      { url: 'https://example.com/a', lastmod: '2026-10-20T00:00:00.000Z' },
      { url: 'https://example.com/b', lastmod: null },
    ];
    const f = mockFetch(() =>
      jsonResponse({ success: true, data: { url: 'https://example.com', links, count: 2, total: 53 } }),
    );
    const site = await clientWith(f).map('https://example.com');
    expect(site.links[0]?.url).toBe('https://example.com/a');
    expect(site.links[1]?.lastmod).toBeNull();
    expect(callAt(f).url).toBe('https://api.hydrafetch.com/v1/web/map');
  });
});

describe('a call that answers 202', () => {
  const accepted = { jobId: 'j-1', status: 'running', poll: '/v1/web/jobs/j-1' };

  it('polls the job and returns the result as if the call had answered directly', async () => {
    vi.useFakeTimers();
    let polls = 0;
    const f = mockFetch((url) => {
      if (url.endsWith('/v1/web/scrape')) return jsonResponse(accepted, 202);
      polls += 1;
      return polls < 2
        ? jsonResponse({ jobId: 'j-1', status: 'running' })
        : jsonResponse({
            jobId: 'j-1',
            status: 'completed',
            result: { data: { url: 'https://example.com', markdown: '# Hi' } },
          });
    });
    const pending = clientWith(f).scrape('https://example.com');
    await vi.advanceTimersByTimeAsync(5_000);
    const page = await pending;
    vi.useRealTimers();

    expect(page.markdown).toBe('# Hi');
    expect(callAt(f, 1).url).toBe('https://api.hydrafetch.com/v1/web/jobs/j-1');
  });

  it('throws the error the job failed with', async () => {
    vi.useFakeTimers();
    const f = mockFetch((url) =>
      url.endsWith('/v1/web/search')
        ? jsonResponse(accepted, 202)
        : jsonResponse({
            jobId: 'j-1',
            status: 'failed',
            error: { code: 'SERVICE_UNAVAILABLE', message: 'walled', status: 503 },
          }),
    );
    const pending = clientWith(f).search('q').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(3_000);
    const err = await pending;
    vi.useRealTimers();

    expect(err).toBeInstanceOf(HydrafetchError);
    expect(err).toMatchObject({ code: 'SERVICE_UNAVAILABLE', status: 503 });
  });

  it('never sends the call again when the job it started fails', async () => {
    vi.useFakeTimers();
    const f = mockFetch((url) =>
      url.endsWith('/v1/web/search')
        ? jsonResponse(accepted, 202)
        : jsonResponse({
            jobId: 'j-1',
            status: 'failed',
            error: { code: 'SERVICE_UNAVAILABLE', message: 'walled', status: 503 },
          }),
    );
    const pending = clientWith(f, { maxRetries: 2 }).search('q').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
    vi.useRealTimers();

    const posts = f.mock.calls.filter((c) => String(c[0]).endsWith('/v1/web/search'));
    expect(posts).toHaveLength(1);
  });
});

describe('idempotency', () => {
  it('sends one key per call and reuses it on that call\'s retries', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const f = mockFetch(() => {
      calls += 1;
      return calls === 1
        ? jsonResponse({ success: false, error: { message: 'busy' } }, 503)
        : jsonResponse({ success: true, data: { markdown: 'ok' } });
    });
    const client = clientWith(f, { maxRetries: 2 });
    const first = client.scrape('https://example.com');
    await vi.advanceTimersByTimeAsync(5_000);
    await first;
    await client.scrape('https://example.com');
    vi.useRealTimers();

    const keys = [0, 1, 2].map((i) => headersOf(f, i)['Idempotency-Key']);
    expect(keys[0]).toBeTruthy();
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[1]);
  });
});

describe('retry timing', () => {
  it('waits as long as Retry-After asks before trying again', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const f = mockFetch(() => {
      calls += 1;
      return calls === 1
        ? new Response(JSON.stringify({ success: false, error: { message: 'slow' } }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '7' },
          })
        : jsonResponse({ success: true, data: { markdown: 'ok' } });
    });
    const pending = clientWith(f, { maxRetries: 2 }).scrape('https://example.com');
    await vi.advanceTimersByTimeAsync(6_900);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    const page = await pending;
    vi.useRealTimers();

    expect(page.markdown).toBe('ok');
    expect(calls).toBe(2);
  });

  it('gives up at once when asked to wait longer than it should block', async () => {
    const f = mockFetch(() =>
      jsonResponse(
        { success: false, error: { message: 'later', details: { retryAfterSeconds: 900 } } },
        503,
      ),
    );
    const err = await clientWith(f, { maxRetries: 3 })
      .scrape('https://example.com')
      .catch((e: unknown) => e);

    expect(err).toMatchObject({ status: 503, retryAfter: 900 });
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('monitors', () => {
  const monitor = { id: 'mon_1', name: 'Pricing', status: 'active' };

  it('creates a monitor with the targets, schedule and goal as given', async () => {
    const f = mockFetch(() => jsonResponse({ success: true, data: monitor }, 201));
    const out = await clientWith(f).createMonitor({
      name: 'Pricing',
      schedule: { every: '1h' },
      targets: [
        { type: 'pages', urls: ['https://acme.com/pricing'], goal: 'the price drops' },
        { type: 'site', url: 'https://acme.com/blog' },
        { type: 'search', query: 'acme series b' },
      ],
      email: 'daily',
    });
    expect(out).toEqual(monitor);
    expect(callAt(f).url).toBe('https://api.hydrafetch.com/v1/web/monitors');
    expect(callAt(f).init.method).toBe('POST');
    expect(bodyOf(f)).toMatchObject({
      schedule: { every: '1h' },
      email: 'daily',
      targets: [
        { type: 'pages', goal: 'the price drops' },
        { type: 'site', url: 'https://acme.com/blog' },
        { type: 'search', query: 'acme series b' },
      ],
    });
  });

  it('pages through monitors and their checks with limit and offset', async () => {
    const f = mockFetch(() => jsonResponse({ success: true, data: [] }));
    const hf = clientWith(f);
    await hf.listMonitors({ limit: 10, offset: 20 });
    await hf.listMonitorChecks('mon_1', { limit: 5 });
    expect(callAt(f, 0).url).toBe('https://api.hydrafetch.com/v1/web/monitors?limit=10&offset=20');
    expect(callAt(f, 1).url).toBe('https://api.hydrafetch.com/v1/web/monitors/mon_1/checks?limit=5');
  });

  it('updates with PATCH, deletes with DELETE and starts a check with POST', async () => {
    const f = mockFetch((url, init) =>
      init.method === 'DELETE' ? new Response(null, { status: 204 }) : jsonResponse({ success: true, data: monitor }),
    );
    const hf = clientWith(f);
    await hf.updateMonitor('mon_1', { status: 'paused' });
    await hf.deleteMonitor('mon_1');
    await hf.runMonitor('mon_1');
    await hf.getMonitorCheck('mon_1', 'chk 1');
    expect([0, 1, 2, 3].map((i) => [callAt(f, i).init.method, callAt(f, i).url])).toEqual([
      ['PATCH', 'https://api.hydrafetch.com/v1/web/monitors/mon_1'],
      ['DELETE', 'https://api.hydrafetch.com/v1/web/monitors/mon_1'],
      ['POST', 'https://api.hydrafetch.com/v1/web/monitors/mon_1/run'],
      ['GET', 'https://api.hydrafetch.com/v1/web/monitors/mon_1/checks/chk%201'],
    ]);
    expect(bodyOf(f, 0)).toEqual({ status: 'paused' });
  });

  it('surfaces the paid-plan refusal as a typed error', async () => {
    const f = mockFetch(() =>
      jsonResponse(
        { success: false, error: { code: 'FORBIDDEN', message: 'Monitors are available on paid plans.' } },
        403,
      ),
    );
    const err = await clientWith(f)
      .createMonitor({ name: 'x', schedule: { every: '1d' }, targets: [{ type: 'search', query: 'q' }] })
      .catch((e) => e);
    expect(err).toBeInstanceOf(HydrafetchError);
    expect(err.status).toBe(403);
  });
});

describe('companies', () => {
  const company = { id: 'org_1', domain: 'stripe.com', name: 'Stripe' };

  it('enriches by domain or by LinkedIn page with a GET', async () => {
    const f = mockFetch(() => jsonResponse({ success: true, data: { company, enriching: false } }));
    const hf = clientWith(f);
    expect(await hf.enrichCompany('stripe.com')).toEqual({ company, enriching: false });
    await hf.enrichCompany({ linkedin: 'https://www.linkedin.com/company/stripe/' });
    expect(callAt(f, 0).init.method).toBe('GET');
    expect(callAt(f, 0).url).toBe('https://api.hydrafetch.com/v1/web/companies/enrich?domain=stripe.com');
    expect(callAt(f, 1).url).toBe(
      'https://api.hydrafetch.com/v1/web/companies/enrich?linkedin=https%3A%2F%2Fwww.linkedin.com%2Fcompany%2Fstripe%2F',
    );
  });

  it('gives null for a company that cannot be found, not the response envelope', async () => {
    const f = mockFetch(() => jsonResponse({ success: true, data: null, meta: { requestId: 'req_1' } }));
    expect(await clientWith(f).enrichCompany('nobody.example')).toBeNull();
  });

  it('posts search filters and returns the page with its cursor and total', async () => {
    const page = { results: [company], nextCursor: 'eyJvIjoxfQ', total: 184, totalIsLowerBound: false };
    const f = mockFetch(() => jsonResponse({ success: true, data: page }));
    const out = await clientWith(f).searchCompanies({
      query: 'payroll',
      countries: ['DE'],
      employeeCountBuckets: ['11-50'],
      limit: 1,
      includeTotal: true,
    });
    expect(out).toEqual(page);
    expect(callAt(f).url).toBe('https://api.hydrafetch.com/v1/web/companies/search');
    expect(bodyOf(f)).toEqual({
      query: 'payroll',
      countries: ['DE'],
      employeeCountBuckets: ['11-50'],
      limit: 1,
      includeTotal: true,
    });
  });

  it('matches a name with its hints and returns the candidates best first', async () => {
    const candidates = [{ company, score: 1, matchedOn: ['domain'] }];
    const f = mockFetch(() => jsonResponse({ success: true, data: { candidates } }));
    const out = await clientWith(f).resolveCompany('Stripe', { country: 'US', domain: 'stripe.com' });
    expect(out).toEqual(candidates);
    expect(callAt(f).url).toBe('https://api.hydrafetch.com/v1/web/companies/resolve');
    expect(bodyOf(f)).toEqual({ name: 'Stripe', country: 'US', domain: 'stripe.com' });
  });
});

describe('investors', () => {
  const investor = { id: '019a5b21-4c8e-7d30-a1f2-6e9b0c3d7a14', kind: 'investor', name: 'Acme Ventures' };

  it('posts search filters and sort, and returns the page with its cursor and total', async () => {
    const page = { results: [investor], nextCursor: 'eyJzIjoicCJ9', total: 96, totalIsLowerBound: false };
    const f = mockFetch(() => jsonResponse({ success: true, data: page }));
    const out = await clientWith(f).searchInvestors({
      types: ['vc'],
      stages: ['seed'],
      countries: ['IN'],
      lastInvestedAfter: '2026-01-01',
      sort: 'portfolioSize',
      limit: 1,
    });
    expect(out).toEqual(page);
    expect(callAt(f).url).toBe('https://api.hydrafetch.com/v1/web/investors/search');
    expect(bodyOf(f)).toEqual({
      types: ['vc'],
      stages: ['seed'],
      countries: ['IN'],
      lastInvestedAfter: '2026-01-01',
      sort: 'portfolioSize',
      limit: 1,
    });
  });

  it('gets one investor by id, and null for an id it does not hold', async () => {
    const f = mockFetch((url) =>
      jsonResponse({ success: true, data: url.endsWith(investor.id) ? { investor } : null }),
    );
    const hf = clientWith(f);
    expect(await hf.getInvestor(investor.id)).toEqual({ investor });
    expect(await hf.getInvestor('019a5b21-0000-7000-8000-000000000000')).toBeNull();
    expect(callAt(f, 0).init.method).toBe('GET');
    expect(callAt(f, 0).url).toBe(`https://api.hydrafetch.com/v1/web/investors/${investor.id}`);
  });

  it('pages a portfolio with the cursor and limit in the query', async () => {
    const page = { companies: [], nextCursor: null, total: 214 };
    const f = mockFetch(() => jsonResponse({ success: true, data: page }));
    expect(await clientWith(f).investorPortfolio(investor.id, { cursor: 'eyJvIjoxMH0', limit: 10 })).toEqual(page);
    expect(callAt(f).url).toBe(
      `https://api.hydrafetch.com/v1/web/investors/${investor.id}/portfolio?cursor=eyJvIjoxMH0&limit=10`,
    );
  });
});
