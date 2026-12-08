import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Batchclassify } from '../nodes/Batchclassify/Batchclassify.node';
import { executeContext, mockHttp, type Handler, type ParamValue } from './harness';
import {
	failedResult,
	IMAGE_LABELER_ID,
	LABELER_ID,
	labeler,
	labelResponse,
	okResult,
} from './fixtures';

vi.mock('n8n-workflow', async (importOriginal) => ({
	...(await importOriginal<typeof import('n8n-workflow')>()),
	sleep: vi.fn(async () => {}),
}));

const KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;
const node = new Batchclassify();

const tickets: INodeExecutionData[] = [
	{ json: { ticket_id: 1, message: 'I was charged twice', internal_notes: 'x'.repeat(50) } },
	{ json: { ticket_id: 2, message: 'Export button is broken' } },
	{ json: { ticket_id: 3, message: 'hello?' } },
];

const labelerParams: Record<string, ParamValue> = {
	resource: 'label',
	operation: 'labelWithLabeler',
	labeler: { __rl: true, mode: 'list', value: LABELER_ID },
	input: 'row',
	rowData: 'autoMap',
	options: {},
};

function labelHandler(overrides: Partial<Record<string, Handler>> = {}): Handler {
	return (request, index) => {
		const custom = overrides[`${request.method} ${request.path}`];
		if (custom) return custom(request, index);
		if (request.method === 'GET' && request.path === `/v1/labelers/${LABELER_ID}`) {
			return { statusCode: 200, body: labeler() };
		}
		if (request.method === 'POST' && request.path.endsWith('/label')) {
			const count = Array.isArray(request.body?.rows)
				? (request.body.rows as unknown[]).length
				: Array.isArray(request.body?.image_urls)
					? (request.body.image_urls as unknown[]).length
					: 1;
			return {
				statusCode: 200,
				body: labelResponse(Array.from({ length: count }, (_, i) => okResult(i))),
			};
		}
		return { statusCode: 404, body: { error: 'not_found', message: 'No such route' } };
	};
}

async function run(options: Parameters<typeof executeContext>[0]) {
	return await node.execute.call(executeContext(options));
}

beforeEach(() => {
	vi.mocked(sleep).mockClear();
});

describe('Label With Labeler', () => {
	it('auto-maps only the fields the labeler reads and sends one micro-batch', async () => {
		const http = mockHttp(labelHandler());
		const [output] = await run({ params: labelerParams, items: tickets, http });

		expect(http.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
			`GET /v1/labelers/${LABELER_ID}`,
			`POST /v1/labelers/${LABELER_ID}/label`,
		]);
		const post = http.requests[1];
		expect(post.body).toEqual({
			rows: [
				{ message: 'I was charged twice' },
				{ message: 'Export button is broken' },
				{ message: 'hello?' },
			],
		});
		expect(post.headers['Idempotency-Key']).toMatch(KEY_PATTERN);
		expect(post.timeout).toBe(120000);

		expect(output).toHaveLength(3);
		expect(output[0].json).toMatchObject({
			ticket_id: 1,
			status: 'ok',
			labels: { is_urgent: true, topic: 'Billing' },
			confidence: { is_urgent: 0.9, topic: 0.99 },
			min_confidence: 0.9,
			low_confidence: false,
			credits_used: 1,
			request_id: '9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f',
			labeler_id: LABELER_ID,
			balance: 4210,
		});
		expect(output[0].json.raw).toBeUndefined();
		expect(output.map((item) => item.pairedItem)).toEqual([{ item: 0 }, { item: 1 }, { item: 2 }]);
	});

	it('sends a single row as "row" and can drop input fields and add the raw result', async () => {
		const http = mockHttp(labelHandler());
		const [output] = await run({
			params: { ...labelerParams, options: { includeInput: false, includeRaw: true } },
			items: [tickets[1]],
			http,
		});

		expect(http.requests[1].body).toEqual({ row: { message: 'Export button is broken' } });
		expect(output[0].json.ticket_id).toBeUndefined();
		expect(output[0].json.raw).toMatchObject({ result: { index: 0, status: 'ok' }, balance: 4210 });
	});

	it('sends the whole item when the labeler reads every field', async () => {
		const http = mockHttp(
			labelHandler({
				[`GET /v1/labelers/${LABELER_ID}`]: () => ({
					statusCode: 200,
					body: labeler({ input_fields: null }),
				}),
			}),
		);
		await run({ params: labelerParams, items: [tickets[1]], http });
		expect(http.requests[1].body).toEqual({ row: tickets[1].json });
	});

	it('splits items into requests of Batch Size', async () => {
		const http = mockHttp(labelHandler());
		const items = Array.from({ length: 7 }, (_, i) => ({ json: { message: `ticket ${i}` } }));
		const [output] = await run({
			params: { ...labelerParams, options: { batchSize: 3 } },
			items,
			http,
		});

		const posts = http.requests.filter((request) => request.method === 'POST');
		expect(
			posts.map((request) => (request.body?.rows as unknown[] | undefined)?.length ?? 1),
		).toEqual([3, 3, 1]);
		expect(new Set(posts.map((request) => request.headers['Idempotency-Key'])).size).toBe(3);
		expect(output.map((item) => item.json.message)).toEqual(items.map((item) => item.json.message));
	});

	it('uses fields defined in the node', async () => {
		const http = mockHttp(labelHandler());
		await run({
			params: {
				...labelerParams,
				rowData: 'defineBelow',
				fields: (i: number) => ({
					values: [{ name: 'message', value: `defined ${i}` }, { name: '' }],
				}),
			},
			items: tickets.slice(0, 2),
			http,
		});
		expect(http.requests.map((request) => request.method)).toEqual(['POST']);
		expect(http.requests[0].body).toEqual({
			rows: [{ message: 'defined 0' }, { message: 'defined 1' }],
		});
	});

	it('uses Row JSON', async () => {
		const http = mockHttp(labelHandler());
		await run({
			params: { ...labelerParams, rowData: 'json', jsonRow: '{"review":"great"}' },
			items: [tickets[0]],
			http,
		});
		expect(http.requests[0].body).toEqual({ row: { review: 'great' } });
	});

	it('keeps the same idempotency key when n8n retries the same execution', async () => {
		const first = mockHttp(labelHandler());
		const again = mockHttp(labelHandler());
		const other = mockHttp(labelHandler());
		await run({ params: labelerParams, items: tickets, http: first, executionId: '42' });
		await run({ params: labelerParams, items: tickets, http: again, executionId: '42' });
		await run({ params: labelerParams, items: tickets, http: other, executionId: '43' });

		const key = (http: ReturnType<typeof mockHttp>) => http.requests[1].headers['Idempotency-Key'];
		expect(key(first)).toBe(key(again));
		expect(key(first)).not.toBe(key(other));
		expect(String(key(first)).startsWith('n8n:42:')).toBe(true);
	});

	it('fails fast on an invalid item before anything is charged', async () => {
		const http = mockHttp(labelHandler());
		await expect(
			run({
				params: {
					...labelerParams,
					rowData: 'json',
					jsonRow: (i: number) => (i === 1 ? '[1]' : '{}'),
				},
				items: tickets,
				http,
			}),
		).rejects.toThrow('Row JSON must be an object');
		expect(http.requests).toHaveLength(0);
	});

	it('with Continue On Fail, labels the valid items and returns an error item for the bad one', async () => {
		const http = mockHttp(labelHandler());
		const [output] = await run({
			params: {
				...labelerParams,
				rowData: 'json',
				jsonRow: (i: number) => (i === 1 ? '[1]' : '{"a":1}'),
			},
			items: tickets,
			http,
			continueOnFail: true,
		});
		expect(http.requests[0].body).toEqual({ rows: [{ a: 1 }, { a: 1 }] });
		expect(output.map((item) => item.json.status)).toEqual(['ok', 'failed', 'ok']);
		expect(output[1].json.error).toBe('Row JSON must be an object');
		expect(output[1].error).toBeInstanceOf(NodeOperationError);
	});

	it('requires a labeler', async () => {
		const http = mockHttp(labelHandler());
		await expect(
			run({
				params: { ...labelerParams, labeler: { __rl: true, mode: 'list', value: ' ' } },
				http,
			}),
		).rejects.toThrow('Choose a labeler');
	});
});

describe('Label With Inline Spec', () => {
	const spec = {
		title: 'Shipping complaints',
		fields: ['review'],
		questions: [{ id: 'complains', type: 'noul', instructions: 'Complains?', criteria: {} }],
	};

	it('posts the spec to /v1/label with only the spec fields', async () => {
		const http = mockHttp(labelHandler());
		const [output] = await run({
			params: { ...labelerParams, operation: 'labelWithSpec', spec: JSON.stringify(spec) },
			items: [{ json: { review: 'late', id: 9 } }, { json: { review: 'fine', id: 10 } }],
			http,
		});
		expect(http.requests).toHaveLength(1);
		expect(http.requests[0].path).toBe('/v1/label');
		expect(http.requests[0].body).toEqual({ spec, rows: [{ review: 'late' }, { review: 'fine' }] });
		expect(output).toHaveLength(2);
	});

	it('rejects a spec without questions', async () => {
		const http = mockHttp(labelHandler());
		await expect(
			run({
				params: { ...labelerParams, operation: 'labelWithSpec', spec: '{"title":"x"}' },
				http,
			}),
		).rejects.toThrow('The spec needs a title and at least one question');
		await expect(
			run({ params: { ...labelerParams, operation: 'labelWithSpec', spec: '{nope' }, http }),
		).rejects.toThrow('The spec is not valid JSON');
		expect(http.requests).toHaveLength(0);
	});
});

describe('images', () => {
	const imageParams: Record<string, ParamValue> = {
		...labelerParams,
		labeler: { __rl: true, mode: 'id', value: IMAGE_LABELER_ID },
		input: 'image',
		imageSource: 'url',
	};

	it('sends one image_url, or image_urls for several items', async () => {
		const single = mockHttp(labelHandler());
		await run({
			params: { ...imageParams, imageUrl: ' https://cdn.example.com/a.jpg ' },
			http: single,
		});
		expect(single.requests[0].path).toBe(`/v1/labelers/${IMAGE_LABELER_ID}/label`);
		expect(single.requests[0].body).toEqual({ image_url: 'https://cdn.example.com/a.jpg' });

		const many = mockHttp(labelHandler());
		const [output] = await run({
			params: { ...imageParams, imageUrl: (i: number) => `https://cdn.example.com/${i}.jpg` },
			items: [{ json: {} }, { json: {} }],
			http: many,
		});
		expect(many.requests[0].body).toEqual({
			image_urls: ['https://cdn.example.com/0.jpg', 'https://cdn.example.com/1.jpg'],
		});
		expect(output).toHaveLength(2);
	});

	it('rejects non-https image URLs', async () => {
		const http = mockHttp(labelHandler());
		await expect(
			run({ params: { ...imageParams, imageUrl: 'http://cdn.example.com/a.jpg' }, http }),
		).rejects.toThrow('The image URL must start with https://');
		expect(http.requests).toHaveLength(0);
	});

	it('sends binary images one per request as data URLs', async () => {
		const http = mockHttp(labelHandler());
		const png = Buffer.from('fake-png-bytes-for-test');
		const items: INodeExecutionData[] = [0, 1].map(() => ({
			json: {},
			binary: { data: { data: png.toString('base64'), mimeType: 'image/png' } },
		}));
		const [output] = await run({
			params: { ...imageParams, imageSource: 'binary', binaryPropertyName: 'data' },
			items,
			http,
		});
		expect(http.requests).toHaveLength(2);
		for (const request of http.requests) {
			expect(request.body).toEqual({
				image_base64: `data:image/png;base64,${png.toString('base64')}`,
			});
		}
		expect(output).toHaveLength(2);
	});
});

describe('failures', () => {
	it('maps a 422 with results to per-item errors', async () => {
		const reject: Handler = () => ({
			statusCode: 422,
			body: {
				error: 'unprocessable',
				message: 'No input could be labeled',
				...labelResponse([
					failedResult(0, 'This image is too big'),
					failedResult(1, 'This image is too big'),
				]),
			},
		});
		const handlerOverrides = { [`POST /v1/labelers/${LABELER_ID}/label`]: reject };

		await expect(
			run({
				params: labelerParams,
				items: tickets.slice(0, 2),
				http: mockHttp(labelHandler(handlerOverrides)),
			}),
		).rejects.toThrow('batchclassify could not label this item: This image is too big');

		const [output] = await run({
			params: labelerParams,
			items: tickets.slice(0, 2),
			http: mockHttp(labelHandler(handlerOverrides)),
			continueOnFail: true,
		});
		expect(output.map((item) => [item.json.status, item.json.error])).toEqual([
			['failed', 'This image is too big'],
			['failed', 'This image is too big'],
		]);
		expect(output[0].error).toBeInstanceOf(NodeOperationError);
		expect(output[0].json.ticket_id).toBe(1);
	});

	it('retries rows that failed for a temporary reason once, in a new request', async () => {
		let calls = 0;
		const http = mockHttp(
			labelHandler({
				[`POST /v1/labelers/${LABELER_ID}/label`]: (request) => {
					calls++;
					if (calls === 1) {
						return {
							statusCode: 200,
							body: labelResponse([
								okResult(0),
								failedResult(1, 'This row took too long to label'),
								okResult(2),
							]),
						};
					}
					expect(request.body).toEqual({ row: { message: 'Export button is broken' } });
					return { statusCode: 200, body: labelResponse([okResult(0, 0.6)]) };
				},
			}),
		);
		const [output] = await run({ params: labelerParams, items: tickets, http });

		const posts = http.requests.filter((request) => request.method === 'POST');
		expect(posts).toHaveLength(2);
		expect(posts[0].headers['Idempotency-Key']).not.toBe(posts[1].headers['Idempotency-Key']);
		expect(sleep).toHaveBeenCalledWith(2000);
		expect(output.map((item) => item.json.status)).toEqual(['ok', 'ok', 'ok']);
		expect(output[1].json).toMatchObject({ min_confidence: 0.6, low_confidence: true });
	});

	it('does not retry rows that failed for a permanent reason', async () => {
		const http = mockHttp(
			labelHandler({
				[`POST /v1/labelers/${LABELER_ID}/label`]: () => ({
					statusCode: 200,
					body: labelResponse([okResult(0), failedResult(1, 'This row is empty')]),
				}),
			}),
		);
		const [output] = await run({
			params: labelerParams,
			items: tickets.slice(0, 2),
			http,
			continueOnFail: true,
		});
		expect(http.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
		expect(output[1].json).toMatchObject({ status: 'failed', error: 'This row is empty' });
	});

	it('surfaces API errors with message, code, hint and request id', async () => {
		const http = mockHttp(
			labelHandler({
				[`POST /v1/labelers/${LABELER_ID}/label`]: () => ({
					statusCode: 402,
					headers: { 'x-request-id': 'req_abc' },
					body: {
						error: 'insufficient_credit',
						message: 'This needs 3 credits and your balance is 1; top up to continue',
						needed: 3,
						balance: 1,
						top_up_url: 'https://app.example.test/app/credits',
					},
				}),
			}),
		);
		const error = (await run({ params: labelerParams, items: tickets, http }).catch(
			(caught: unknown) => caught,
		)) as NodeApiError;

		expect(error).toBeInstanceOf(NodeApiError);
		expect(error.message).toBe('This needs 3 credits and your balance is 1; top up to continue');
		expect(error.description).toBe(
			'Top up your credits at https://app.example.test/app/credits (code insufficient_credit, request req_abc)',
		);
		expect(error.httpCode).toBe('402');
	});

	it('with Continue On Fail, turns a failed request into error items for its rows', async () => {
		const http = mockHttp(
			labelHandler({
				[`POST /v1/labelers/${LABELER_ID}/label`]: () => ({
					statusCode: 401,
					body: { error: 'invalid_api_key', message: 'This API key is invalid or was revoked' },
				}),
			}),
		);
		const [output] = await run({
			params: labelerParams,
			items: tickets,
			http,
			continueOnFail: true,
		});
		expect(output).toHaveLength(3);
		for (const item of output) {
			expect(item.json).toMatchObject({
				status: 'failed',
				error: 'This API key is invalid or was revoked',
			});
			expect((item.error as NodeApiError).description).toContain('Check the API key');
		}
	});

	it('retries a 503 and replays the same idempotency key', async () => {
		let calls = 0;
		const http = mockHttp(
			labelHandler({
				[`POST /v1/labelers/${LABELER_ID}/label`]: (request) => {
					calls++;
					if (calls === 1)
						return { statusCode: 503, body: { error: 'upstream_failed', message: 'busy' } };
					return {
						statusCode: 200,
						body: labelResponse(
							((request.body?.rows as unknown[]) ?? [1]).map((_, i) => okResult(i)),
						),
					};
				},
			}),
		);
		const [output] = await run({ params: labelerParams, items: tickets, http });
		const posts = http.requests.filter((request) => request.method === 'POST');
		expect(posts).toHaveLength(2);
		expect(posts[0].headers['Idempotency-Key']).toBe(posts[1].headers['Idempotency-Key']);
		expect(
			output.every((item: INodeExecutionData) => (item.json as IDataObject).status === 'ok'),
		).toBe(true);
	});
});
