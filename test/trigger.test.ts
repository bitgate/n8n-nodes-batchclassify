import type { IDataObject } from 'n8n-workflow';
import { NodeOperationError, sleep } from 'n8n-workflow';
import { describe, expect, it, vi } from 'vitest';

import { BatchclassifyTrigger } from '../nodes/BatchclassifyTrigger/BatchclassifyTrigger.node';
import { signPayload } from '../nodes/BatchclassifyTrigger/signature';
import { hookContext, mockHttp, networkError, webhookContext, type Handler } from './harness';

vi.mock('n8n-workflow', async (importOriginal) => ({
	...(await importOriginal<typeof import('n8n-workflow')>()),
	sleep: vi.fn(async () => {}),
}));

const trigger = new BatchclassifyTrigger();
const hooks = trigger.webhookMethods.default;
const HOOK_ID = '3d0f7a52-8c1e-4b7a-9f4e-2b6c1d9e8a10';
const SECRET = 'whsec_example00000000000000000000000';
const URL = 'https://n8n.example.com/webhook/abc/webhook';

function remote(overrides: IDataObject = {}): IDataObject {
	return {
		id: HOOK_ID,
		url: URL,
		events: ['batch.completed', 'batch.failed'],
		description: 'n8n: Ticket triage',
		min_confidence: 0.75,
		enabled: true,
		disabled_reason: null,
		created_at: '2026-12-08T10:00:00.000Z',
		...overrides,
	};
}

function listing(...webhooks: IDataObject[]): Handler {
	return (request) => {
		if (request.method === 'GET' && request.path === '/v1/webhooks')
			return { statusCode: 200, body: { webhooks } };
		if (request.method === 'DELETE') return { statusCode: 204 };
		return { statusCode: 404, body: { error: 'not_found', message: 'nope' } };
	};
}

describe('webhook lifecycle', () => {
	it('creates the webhook with the selected events and stores the id and secret', async () => {
		const http = mockHttp(() => ({ statusCode: 201, body: { ...remote(), secret: SECRET } }));
		const { context, staticData } = hookContext({
			params: { events: ['batch.failed', 'batch.completed', 'batch.failed'] },
			http,
		});
		await expect(hooks.create.call(context)).resolves.toBe(true);
		expect(http.requests[0]).toMatchObject({
			method: 'POST',
			path: '/v1/webhooks',
			body: {
				url: URL,
				events: ['batch.completed', 'batch.failed'],
				description: 'n8n: Ticket triage',
			},
		});
		expect(http.requests[0].body?.min_confidence).toBeUndefined();
		expect(staticData).toEqual({ webhookId: HOOK_ID, webhookSecret: SECRET });
	});

	it('sends the confidence threshold for low confidence events', async () => {
		const http = mockHttp(() => ({ statusCode: 201, body: { ...remote(), secret: SECRET } }));
		const { context } = hookContext({
			params: { events: ['label.low_confidence'], minConfidence: 0.6 },
			http,
		});
		await hooks.create.call(context);
		expect(http.requests[0].body).toMatchObject({
			events: ['label.low_confidence'],
			min_confidence: 0.6,
		});
	});

	it('never retries the create on a server error, so no duplicate webhooks appear', async () => {
		const http = mockHttp(() => ({
			statusCode: 500,
			body: { error: 'internal', message: 'boom' },
		}));
		const { context, staticData } = hookContext({ params: { events: ['batch.completed'] }, http });
		await expect(hooks.create.call(context)).rejects.toThrow('boom');
		expect(http.requests).toHaveLength(1);
		expect(staticData).toEqual({});
	});

	it('explains that the n8n URL must be public https', async () => {
		const http = mockHttp(() => ({
			statusCode: 400,
			body: { error: 'invalid_request', message: 'url: must be a public https URL' },
		}));
		const { context } = hookContext({
			params: { events: ['batch.completed'] },
			http,
			webhookUrl: 'http://localhost:5678/webhook/x',
		});
		const error = await hooks.create.call(context).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(NodeOperationError);
		expect((error as Error).message).toBe(
			'batchclassify can only send events to a public https URL',
		);
		expect((error as NodeOperationError).description).toContain('http://localhost:5678/webhook/x');
	});

	it('surfaces the webhook limit', async () => {
		const http = mockHttp(() => ({
			statusCode: 409,
			body: { error: 'limit_reached', message: 'An account can have up to 25 webhooks' },
		}));
		const { context } = hookContext({ params: { events: ['batch.completed'] }, http });
		await expect(hooks.create.call(context)).rejects.toThrow(
			'An account can have up to 25 webhooks',
		);
	});

	it('checkExists is false without stored state and makes no request', async () => {
		const http = mockHttp(listing());
		const { context } = hookContext({ params: { events: ['batch.completed'] }, http });
		await expect(hooks.checkExists.call(context)).resolves.toBe(false);
		expect(http.requests).toHaveLength(0);
	});

	it('checkExists is true when the stored webhook still matches', async () => {
		const http = mockHttp(
			listing(remote({ id: 'other', url: 'https://elsewhere.example.com' }), remote()),
		);
		const { context, staticData } = hookContext({
			params: { events: ['batch.failed', 'batch.completed'] },
			http,
			staticData: { webhookId: HOOK_ID, webhookSecret: SECRET },
		});
		await expect(hooks.checkExists.call(context)).resolves.toBe(true);
		expect(staticData.webhookSecret).toBe(SECRET);
		expect(http.requests.map((request) => request.method)).toEqual(['GET']);
	});

	it.each([
		['the events changed', { events: ['batch.completed'] }],
		['batchclassify disabled it', { enabled: false, disabled_reason: 'HTTP 410' }],
		['the threshold changed', { events: ['label.low_confidence'], min_confidence: 0.5 }],
	])('checkExists replaces the webhook when %s', async (_reason, change) => {
		const http = mockHttp(listing(remote(change)));
		const params =
			'min_confidence' in change
				? { events: ['label.low_confidence'], minConfidence: 0.75 }
				: { events: ['batch.completed', 'batch.failed'] };
		const { context, staticData } = hookContext({
			params,
			http,
			staticData: { webhookId: HOOK_ID, webhookSecret: SECRET },
		});
		await expect(hooks.checkExists.call(context)).resolves.toBe(false);
		expect(http.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
			'GET /v1/webhooks',
			`DELETE /v1/webhooks/${HOOK_ID}`,
		]);
		expect(staticData).toEqual({});
	});

	it('checkExists leaves webhooks on other URLs alone', async () => {
		const http = mockHttp(
			listing(remote({ url: 'https://n8n.example.com/webhook-test/abc/webhook' })),
		);
		const { context, staticData } = hookContext({
			params: { events: ['batch.completed', 'batch.failed'] },
			http,
			staticData: { webhookId: HOOK_ID, webhookSecret: SECRET },
		});
		await expect(hooks.checkExists.call(context)).resolves.toBe(false);
		expect(http.requests.map((request) => request.method)).toEqual(['GET']);
		expect(staticData).toEqual({});
	});

	it('delete removes the webhook, treats 404 as done and clears state', async () => {
		for (const statusCode of [204, 404]) {
			const http = mockHttp(() => ({
				statusCode,
				body: statusCode === 404 ? { error: 'not_found', message: 'gone' } : undefined,
			}));
			const { context, staticData } = hookContext({
				params: {},
				http,
				staticData: { webhookId: HOOK_ID, webhookSecret: SECRET },
			});
			await expect(hooks.delete.call(context)).resolves.toBe(true);
			expect(http.requests[0]).toMatchObject({ method: 'DELETE', path: `/v1/webhooks/${HOOK_ID}` });
			expect(staticData).toEqual({});
		}
	});

	it('delete reports failure and keeps state when batchclassify is unreachable', async () => {
		vi.mocked(sleep).mockClear();
		const http = mockHttp(() => networkError('ECONNREFUSED'));
		const { context, staticData, warn } = hookContext({
			params: {},
			http,
			staticData: { webhookId: HOOK_ID, webhookSecret: SECRET },
		});
		await expect(hooks.delete.call(context)).resolves.toBe(false);
		expect(http.requests).toHaveLength(5);
		expect(warn).toHaveBeenCalledOnce();
		expect(staticData).toEqual({ webhookId: HOOK_ID, webhookSecret: SECRET });
	});
});

describe('webhook delivery', () => {
	const now = Math.floor(Date.now() / 1000);
	const event = {
		id: '8f2e1d0c-9b8a-4c7d-8e6f-5a4b3c2d1e0f',
		type: 'batch.completed',
		created: now,
		data: { batch_id: 'b1', status: 'completed', rows_total: 3 },
	};

	function deliver(
		body: IDataObject,
		options: {
			secret?: string;
			header?: string;
			events?: string[];
			mode?: 'manual' | 'trigger';
			stored?: IDataObject;
		} = {},
	) {
		const rawBody = JSON.stringify(body);
		const signature =
			options.header ??
			`t=${now},v1=${signPayload(options.secret ?? SECRET, String(now), rawBody)}`;
		return webhookContext({
			params: { events: options.events ?? ['batch.completed'] },
			staticData: options.stored ?? { webhookId: HOOK_ID, webhookSecret: SECRET },
			rawBody,
			headers: { 'batchclassify-signature': signature, 'batchclassify-event': String(body.type) },
			mode: options.mode,
		});
	}

	it('emits the event data for a valid signature', async () => {
		const { context } = deliver(event);
		const result = await trigger.webhook.call(context);
		expect(result.workflowData).toEqual([
			[
				{
					json: {
						event: 'batch.completed',
						event_id: event.id,
						event_created: now,
						batch_id: 'b1',
						status: 'completed',
						rows_total: 3,
					},
				},
			],
		]);
	});

	it('rejects a tampered body with 401', async () => {
		const rawBody = JSON.stringify(event);
		const signature = `t=${now},v1=${signPayload(SECRET, String(now), rawBody)}`;
		const { context, response } = webhookContext({
			params: { events: ['batch.completed'] },
			staticData: { webhookId: HOOK_ID, webhookSecret: SECRET },
			rawBody: rawBody.replace('"rows_total":3', '"rows_total":3000'),
			headers: { 'batchclassify-signature': signature },
		});
		const result = await trigger.webhook.call(context);
		expect(result).toEqual({ noWebhookResponse: true });
		expect(response.status).toHaveBeenCalledWith(401);
		expect(response.json).toHaveBeenCalledWith({ error: 'invalid_signature' });
	});

	it('rejects a wrong secret, a missing header and a missing stored secret', async () => {
		for (const options of [
			{ secret: 'whsec_dummy000000000000000000000000000' },
			{ header: '' },
			{ stored: {} },
		]) {
			const { context, response } = deliver(event, options);
			expect(await trigger.webhook.call(context)).toEqual({ noWebhookResponse: true });
			expect(response.status).toHaveBeenCalledWith(401);
		}
	});

	it('acknowledges events that are not selected without running the workflow', async () => {
		const { context } = deliver({ ...event, type: 'batch.failed' });
		expect(await trigger.webhook.call(context)).toEqual({ webhookResponse: { received: true } });
	});

	it('runs test events only while the editor listens', async () => {
		const test = {
			...event,
			type: 'webhook.test',
			data: { sample_of: 'batch.completed', batch_id: 'sample' },
		};
		const listening = await trigger.webhook.call(deliver(test, { mode: 'manual' }).context);
		expect(listening.workflowData?.[0][0].json).toMatchObject({
			event: 'webhook.test',
			batch_id: 'sample',
		});

		const active = await trigger.webhook.call(deliver(test, { mode: 'trigger' }).context);
		expect(active).toEqual({ webhookResponse: { received: true } });

		const otherSample = await trigger.webhook.call(
			deliver({ ...test, data: { sample_of: 'batch.failed' } }, { mode: 'manual' }).context,
		);
		expect(otherSample).toEqual({ webhookResponse: { received: true } });
	});
});

describe('trigger description', () => {
	it('is a webhook trigger without inputs', () => {
		expect(trigger.description.inputs).toEqual([]);
		expect(trigger.description.webhooks?.[0]).toMatchObject({
			httpMethod: 'POST',
			responseMode: 'onReceived',
		});
		expect(trigger.description.usableAsTool).toBeUndefined();
	});
});
