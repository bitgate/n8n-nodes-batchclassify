import { NodeApiError, sleep, type JsonObject } from 'n8n-workflow';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { apiRequest, idempotencyKey } from '../nodes/Batchclassify/transport';
import { executeContext, mockHttp, networkError, NODE, type Handler } from './harness';

vi.mock('n8n-workflow', async (importOriginal) => ({
	...(await importOriginal<typeof import('n8n-workflow')>()),
	sleep: vi.fn(async () => {}),
}));

function sequence(...responses: Array<ReturnType<Handler>>): Handler {
	return (_request, index) => responses[Math.min(index, responses.length - 1)];
}

const ok = { statusCode: 200, body: { ok: true } };

async function call(
	handler: Handler,
	request: Partial<Parameters<typeof apiRequest>[0]> = {},
	baseUrl?: string,
) {
	const http = mockHttp(handler);
	const context = executeContext({ params: {}, http, baseUrl });
	const promise = apiRequest.call(context, { method: 'GET', path: '/v1/me', ...request });
	return { http, promise };
}

beforeEach(() => {
	vi.mocked(sleep).mockClear();
});

describe('apiRequest', () => {
	it('calls the credential base URL with JSON, a user agent and the idempotency key', async () => {
		const { http, promise } = await call(sequence(ok), {
			method: 'POST',
			path: '/v1/batches',
			body: { a: 1 },
			idempotencyKey: 'n8n:1:abc',
		});
		await expect(promise).resolves.toEqual({
			statusCode: 200,
			body: { ok: true },
			requestId: 'req_1',
		});
		const options = http.fn.mock.calls[0][1];
		expect(options).toMatchObject({
			method: 'POST',
			url: 'https://api.example.test/v1/batches',
			body: { a: 1 },
			json: true,
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
			timeout: 30000,
		});
		expect(options.headers).toMatchObject({
			'Idempotency-Key': 'n8n:1:abc',
			'User-Agent': 'n8n-nodes-batchclassify',
			Accept: 'application/json',
		});
	});

	it('trims trailing slashes from the base URL and falls back to the default', async () => {
		const custom = await call(sequence(ok), {}, 'https://api.example.test///');
		await custom.promise;
		expect(custom.http.requests[0].url).toBe('https://api.example.test/v1/me');

		const fallback = await call(sequence(ok), {}, '  ');
		await fallback.promise;
		expect(fallback.http.requests[0].url).toBe('https://batchclassify.com/v1/me');
	});

	it('waits for Retry-After on 429, capped at 60 seconds', async () => {
		const { http, promise } = await call(
			sequence(
				{
					statusCode: 429,
					headers: { 'retry-after': '3' },
					body: { error: 'rate_limited', message: 'slow' },
				},
				{
					statusCode: 429,
					headers: { 'retry-after': '900' },
					body: { error: 'rate_limited', message: 'slow' },
				},
				ok,
			),
		);
		await expect(promise).resolves.toMatchObject({ statusCode: 200 });
		expect(http.requests).toHaveLength(3);
		expect(vi.mocked(sleep).mock.calls).toEqual([[3000], [60000]]);
	});

	it('backs off exponentially on 5xx and gives up after 5 attempts', async () => {
		const { http, promise } = await call(
			sequence({ statusCode: 502, body: { error: 'upstream_failed', message: 'Bad gateway' } }),
		);
		const error = (await promise.catch((caught: unknown) => caught)) as NodeApiError;
		expect(error).toBeInstanceOf(NodeApiError);
		expect(error.message).toBe('Bad gateway');
		expect(error.description).toBe(
			'Labeling is unavailable right now; try again in a minute (code upstream_failed, request req_5)',
		);
		expect(http.requests).toHaveLength(5);
		expect(vi.mocked(sleep).mock.calls).toEqual([[1000], [2000], [4000], [8000]]);
	});

	it('retries network errors for idempotent requests only', async () => {
		const safe = await call(sequence(networkError('ECONNRESET'), ok));
		await expect(safe.promise).resolves.toMatchObject({ statusCode: 200 });
		expect(safe.http.requests).toHaveLength(2);

		const unsafe = await call(sequence(networkError('ECONNRESET'), ok), {
			method: 'POST',
			unsafe: true,
		});
		const error = (await unsafe.promise.catch((caught: unknown) => caught)) as NodeApiError;
		expect(error).toBeInstanceOf(NodeApiError);
		expect(error.message).toMatch(/connection|reach/i);
		expect(unsafe.http.requests).toHaveLength(1);
	});

	it('retries network errors that n8n already wrapped in a NodeApiError', async () => {
		const wrapped = new NodeApiError(NODE, networkError('ECONNRESET') as unknown as JsonObject);
		const { promise, http } = await call(sequence(wrapped, ok), {
			method: 'POST',
			idempotencyKey: 'n8n:1:abc',
		});
		await expect(promise).resolves.toMatchObject({ statusCode: 200 });
		expect(http.requests).toHaveLength(2);
		expect(http.requests[1].headers).toMatchObject({ 'Idempotency-Key': 'n8n:1:abc' });
	});

	it('only retries 429 and in-progress replays for unsafe requests', async () => {
		const failing = await call(
			sequence({ statusCode: 500, body: { error: 'internal', message: 'oops' } }, ok),
			{
				method: 'POST',
				unsafe: true,
			},
		);
		await expect(failing.promise).rejects.toThrow('oops');
		expect(failing.http.requests).toHaveLength(1);

		const busy = await call(
			sequence(
				{ statusCode: 409, body: { error: 'idempotency_in_progress', message: 'still running' } },
				ok,
			),
			{ method: 'POST', unsafe: true },
		);
		await expect(busy.promise).resolves.toMatchObject({ statusCode: 200 });
		expect(busy.http.requests).toHaveLength(2);
	});

	it('does not retry client errors', async () => {
		const { http, promise } = await call(
			sequence({
				statusCode: 404,
				body: { error: 'not_found', message: 'No labeler with this ID' },
			}),
		);
		const error = (await promise.catch((caught: unknown) => caught)) as NodeApiError;
		expect(error.message).toBe('No labeler with this ID');
		expect(error.description).toBe(
			'Check the ID; it may have been deleted (code not_found, request req_1)',
		);
		expect(error.httpCode).toBe('404');
		expect(http.requests).toHaveLength(1);
	});

	it('returns accepted non-2xx statuses instead of throwing', async () => {
		const { promise } = await call(
			sequence({ statusCode: 404, body: { error: 'not_found', message: 'gone' } }),
			{
				method: 'DELETE',
				acceptStatuses: [404],
			},
		);
		await expect(promise).resolves.toMatchObject({ statusCode: 404 });
	});

	it('handles non-JSON error bodies', async () => {
		const { promise } = await call(sequence({ statusCode: 400, body: '<html>bad</html>' }));
		const error = (await promise.catch((caught: unknown) => caught)) as NodeApiError;
		expect(error.message).toBe('batchclassify answered with HTTP 400');
		expect(error.description).toBe('(code http_400, request req_1)');
	});
});

describe('idempotencyKey', () => {
	it('is stable, scoped and fits the API header rules', () => {
		const key = idempotencyKey('exec 9/x', ['a', 'b']);
		expect(key).toMatch(/^n8n:exec9x:[0-9a-f]{40}$/);
		expect(key).toMatch(/^[A-Za-z0-9_.:-]{8,128}$/);
		expect(idempotencyKey('exec 9/x', ['a', 'b'])).toBe(key);
		expect(idempotencyKey('exec 9/x', ['a', 'c'])).not.toBe(key);
		expect(idempotencyKey('', ['a'])).toMatch(/^n8n:run:/);
		expect(idempotencyKey('x'.repeat(200), ['a']).length).toBeLessThanOrEqual(128);
	});
});
