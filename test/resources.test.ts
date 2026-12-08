import type { ILoadOptionsFunctions } from 'n8n-workflow';
import { sleep } from 'n8n-workflow';
import { describe, expect, it, vi } from 'vitest';

import { BatchclassifyApi } from '../credentials/BatchclassifyApi.credentials';
import { BATCHCLASSIFY_BASE_URL } from '../nodes/Batchclassify/constants';
import { Batchclassify } from '../nodes/Batchclassify/Batchclassify.node';
import { executeContext, mockHttp, type Handler, type ParamValue } from './harness';
import { BATCH_ID, IMAGE_LABELER_ID, LABELER_ID, batch, labeler } from './fixtures';

vi.mock('n8n-workflow', async (importOriginal) => ({
	...(await importOriginal<typeof import('n8n-workflow')>()),
	sleep: vi.fn(async () => {}),
}));

const node = new Batchclassify();

function routes(table: Record<string, Handler>): Handler {
	return (request, index) => {
		const handler = table[`${request.method} ${request.path}`];
		if (!handler)
			return { statusCode: 404, body: { error: 'not_found', message: `No route ${request.path}` } };
		return handler(request, index);
	};
}

async function run(
	params: Record<string, ParamValue>,
	handler: Handler,
	extra: Partial<Parameters<typeof executeContext>[0]> = {},
) {
	const http = mockHttp(handler);
	const [output] = await node.execute.call(executeContext({ params, http, ...extra }));
	return { output, http };
}

describe('Batch', () => {
	const items = [
		{ json: { message: 'one', extra: 1 } },
		{ json: { message: 'two', extra: 2 } },
		{ json: { message: 'three', extra: 3 } },
	];

	it('creates one batch from every input item', async () => {
		const { output, http } = await run(
			{
				resource: 'batch',
				operation: 'create',
				labelingWith: 'labeler',
				labeler: { __rl: true, mode: 'list', value: LABELER_ID },
				rowsFrom: 'items',
				rowData: 'autoMap',
				batchOptions: { name: 'Nightly tickets', notifyEmail: true },
			},
			routes({
				[`GET /v1/labelers/${LABELER_ID}`]: () => ({ statusCode: 200, body: labeler() }),
				'POST /v1/batches': () => ({ statusCode: 202, body: batch() }),
			}),
			{ items },
		);

		const post = http.requests[1];
		expect(post.body).toEqual({
			labeler_id: LABELER_ID,
			rows: [{ message: 'one' }, { message: 'two' }, { message: 'three' }],
			name: 'Nightly tickets',
			notify_email: true,
		});
		expect(post.headers['Idempotency-Key']).toMatch(/^n8n:exec-1:[0-9a-f]{40}$/);
		expect(post.timeout).toBe(120000);
		expect(output).toHaveLength(1);
		expect(output[0].json).toMatchObject({ id: BATCH_ID, status: 'queued' });
		expect(output[0].pairedItem).toEqual([{ item: 0 }, { item: 1 }, { item: 2 }]);
	});

	it('creates a batch with an inline spec', async () => {
		const spec = {
			title: 'Spam',
			questions: [{ id: 'spam', type: 'noul', instructions: 'Spam?', criteria: {} }],
		};
		const { http } = await run(
			{
				resource: 'batch',
				operation: 'create',
				labelingWith: 'spec',
				spec: JSON.stringify(spec),
				rowsFrom: 'items',
				rowData: 'autoMap',
			},
			routes({ 'POST /v1/batches': () => ({ statusCode: 202, body: batch() }) }),
			{ items },
		);
		expect(http.requests).toHaveLength(1);
		expect(http.requests[0].body).toEqual({ spec, rows: items.map((item) => item.json) });
	});

	it('creates one batch per item from a file URL', async () => {
		const { output, http } = await run(
			{
				resource: 'batch',
				operation: 'create',
				labelingWith: 'labeler',
				labeler: { __rl: true, mode: 'id', value: LABELER_ID },
				rowsFrom: 'url',
				sourceUrl: (i: number) => `https://files.example.com/part-${i}.csv`,
				sourceFormat: 'csv',
				batchOptions: {},
			},
			routes({
				'POST /v1/batches': (request) => ({
					statusCode: 202,
					body: batch({ name: request.body?.source_url }),
				}),
			}),
			{ items: items.slice(0, 2) },
		);
		expect(http.requests.map((request) => request.body)).toEqual([
			{
				labeler_id: LABELER_ID,
				source_url: 'https://files.example.com/part-0.csv',
				source_format: 'csv',
			},
			{
				labeler_id: LABELER_ID,
				source_url: 'https://files.example.com/part-1.csv',
				source_format: 'csv',
			},
		]);
		expect(new Set(http.requests.map((request) => request.headers['Idempotency-Key'])).size).toBe(
			2,
		);
		expect(output.map((item) => item.pairedItem)).toEqual([{ item: 0 }, { item: 1 }]);
	});

	it('rejects non-https file URLs and oversized inline batches before calling the API', async () => {
		const base = {
			resource: 'batch',
			operation: 'create',
			labelingWith: 'labeler',
			labeler: { __rl: true, mode: 'id', value: LABELER_ID },
			batchOptions: {},
		};
		const ftp = await run(
			{
				...base,
				rowsFrom: 'url',
				sourceUrl: 'ftp://files.example.com/a.csv',
				sourceFormat: 'auto',
			},
			routes({}),
			{
				continueOnFail: true,
			},
		);
		expect(ftp.output[0].json.error).toBe('The file URL must start with https://');
		expect(ftp.http.requests).toHaveLength(0);

		const huge = 'x'.repeat(6 * 1024 * 1024);
		await expect(
			run(
				{ ...base, rowsFrom: 'items', rowData: 'json', jsonRow: () => ({ text: huge }) },
				routes({}),
				{
					items: [{ json: {} }, { json: {} }],
				},
			),
		).rejects.toThrow('These rows are over the 10 MiB limit for one batch');
	});

	it('gets and cancels a batch', async () => {
		const table = routes({
			[`GET /v1/batches/${BATCH_ID}`]: () => ({
				statusCode: 200,
				body: batch({ status: 'running' }),
			}),
			[`POST /v1/batches/${BATCH_ID}/cancel`]: () => ({
				statusCode: 200,
				body: batch({ status: 'canceled' }),
			}),
		});
		const got = await run({ resource: 'batch', operation: 'get', batchId: ` ${BATCH_ID} ` }, table);
		expect(got.output[0].json.status).toBe('running');
		const canceled = await run(
			{ resource: 'batch', operation: 'cancel', batchId: BATCH_ID },
			table,
		);
		expect(canceled.http.requests[0].method).toBe('POST');
		expect(canceled.output[0].json.status).toBe('canceled');
	});

	it('pages through Get Many with the cursor and honors the limit', async () => {
		const page = (start: number, next: string | null) => ({
			statusCode: 200,
			body: {
				batches: [batch({ id: `b${start}` }), batch({ id: `b${start + 1}` })],
				next_cursor: next,
			},
		});
		const handler: Handler = (request) => {
			if (request.path !== '/v1/batches') return { statusCode: 404, body: {} };
			if (!request.qs?.cursor) return page(0, 'c1');
			if (request.qs.cursor === 'c1') return page(2, 'c2');
			return page(4, null);
		};

		const all = await run({ resource: 'batch', operation: 'getAll', returnAll: true }, handler);
		expect(all.output.map((item) => item.json.id)).toEqual(['b0', 'b1', 'b2', 'b3', 'b4', 'b5']);
		expect(all.http.requests.map((request) => request.qs?.cursor)).toEqual([undefined, 'c1', 'c2']);

		const limited = await run(
			{ resource: 'batch', operation: 'getAll', returnAll: false, limit: 3 },
			handler,
		);
		expect(limited.output.map((item) => item.json.id)).toEqual(['b0', 'b1', 'b2']);
		expect(limited.http.requests).toHaveLength(2);
	});
});

describe('Labeler and Account', () => {
	const table = routes({
		[`GET /v1/labelers/${LABELER_ID}`]: () => ({ statusCode: 200, body: labeler() }),
		'GET /v1/labelers': () => ({
			statusCode: 200,
			body: {
				labelers: [
					labeler(),
					labeler({ id: IMAGE_LABELER_ID, name: 'Shelf photos', kind: 'images' }),
				],
			},
		}),
		'GET /v1/me': () => ({
			statusCode: 200,
			body: { account_id: 'a1', balance_credits: 4210, plan: 'pro', key: null },
		}),
	});

	it('gets one labeler and lists labelers with a limit', async () => {
		const one = await run(
			{
				resource: 'labeler',
				operation: 'get',
				labeler: { __rl: true, mode: 'id', value: LABELER_ID },
			},
			table,
		);
		expect(one.output[0].json.name).toBe('Ticket triage');

		const many = await run(
			{ resource: 'labeler', operation: 'getAll', returnAll: false, limit: 1 },
			table,
		);
		expect(many.output).toHaveLength(1);
		const every = await run({ resource: 'labeler', operation: 'getAll', returnAll: true }, table);
		expect(every.output).toHaveLength(2);
	});

	it('gets the account', async () => {
		const { output, http } = await run({ resource: 'account', operation: 'get' }, table);
		expect(http.requests[0].path).toBe('/v1/me');
		expect(output[0].json).toMatchObject({ balance_credits: 4210, plan: 'pro' });
	});

	it('returns an error item per input with Continue On Fail', async () => {
		const { output } = await run(
			{
				resource: 'labeler',
				operation: 'get',
				labeler: { __rl: true, mode: 'id', value: IMAGE_LABELER_ID },
			},
			table,
			{ continueOnFail: true, items: [{ json: {} }, { json: {} }] },
		);
		expect(output.map((item) => item.json.error)).toEqual([
			`No route /v1/labelers/${IMAGE_LABELER_ID}`,
			`No route /v1/labelers/${IMAGE_LABELER_ID}`,
		]);
		expect(sleep).not.toHaveBeenCalled();
	});

	it('searches labelers for the dropdown', async () => {
		const http = mockHttp(table);
		const context = executeContext({ params: {}, http }) as unknown as ILoadOptionsFunctions;
		const all = await node.methods.listSearch.searchLabelers.call(context);
		expect(all.results).toEqual([
			{ name: 'Ticket triage', value: LABELER_ID },
			{ name: 'Shelf photos (images)', value: IMAGE_LABELER_ID },
		]);
		const filtered = await node.methods.listSearch.searchLabelers.call(context, 'SHELF');
		expect(filtered.results).toEqual([{ name: 'Shelf photos (images)', value: IMAGE_LABELER_ID }]);
		const byId = await node.methods.listSearch.searchLabelers.call(context, LABELER_ID);
		expect(byId.results).toEqual([{ name: 'Ticket triage', value: LABELER_ID }]);
	});
});

describe('credential', () => {
	it('sends the key as a Bearer token and tests it against /v1/me', () => {
		const credential = new BatchclassifyApi();
		expect(credential.name).toBe('batchclassifyApi');
		expect(credential.authenticate).toEqual({
			type: 'generic',
			properties: { headers: { Authorization: '=Bearer {{$credentials.apiKey}}' } },
		});
		expect(credential.test.request).toEqual({
			baseURL: '={{$credentials.baseUrl}}',
			url: '/v1/me',
		});
		const baseUrl = credential.properties.find((property) => property.name === 'baseUrl');
		expect(baseUrl?.default).toBe(BATCHCLASSIFY_BASE_URL);
		const apiKey = credential.properties.find((property) => property.name === 'apiKey');
		expect(apiKey?.typeOptions?.password).toBe(true);
	});

	it('marks the action node usable as an AI Agent tool', () => {
		expect(node.description.usableAsTool).toBe(true);
	});
});
