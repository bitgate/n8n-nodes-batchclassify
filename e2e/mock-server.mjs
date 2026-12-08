import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

export const MOCK_API_KEY = 'bc_live_e2emockkey000000000000000';
export const TABLE_LABELER_ID = '6f1c2b8e-4c1a-4a52-9a53-0c1f3e2d7b10';
export const IMAGE_LABELER_ID = '0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d';

const EVENTS = ['batch.completed', 'batch.failed', 'label.low_confidence'];
const LOW_CONFIDENCE = 0.75;
const MAX_SYNC_ITEMS = 25;
const MAX_WEBHOOKS = 25;
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

const LABELERS = [
	{
		id: TABLE_LABELER_ID,
		name: 'Ticket triage',
		description: 'Urgency and topic of support tickets',
		kind: 'table',
		category_tag: null,
		template_id: null,
		input_fields: ['message'],
		output_fields: [
			{ name: 'is_urgent', question_type: 'noul', type: 'boolean', description: 'Needs help now' },
			{
				name: 'topic',
				question_type: 'choice',
				type: 'string',
				description: 'What the ticket is about',
				enum: ['Billing', 'Bug', 'Other'],
			},
		],
		spec: { title: 'Ticket triage', questions: [] },
		created_at: '2026-12-01T10:00:00.000Z',
		updated_at: '2026-12-01T10:00:00.000Z',
	},
	{
		id: IMAGE_LABELER_ID,
		name: 'Damaged parcels',
		description: '',
		kind: 'images',
		category_tag: null,
		template_id: null,
		input_fields: null,
		output_fields: [
			{ name: 'damaged', question_type: 'noul', type: 'boolean', description: 'Box is damaged' },
		],
		spec: { title: 'Damaged parcels', questions: [] },
		created_at: '2026-12-01T10:00:00.000Z',
		updated_at: '2026-12-01T10:00:00.000Z',
	},
];

function whsecSecret() {
	const bytes = randomBytes(32);
	return `whsec_${Array.from(bytes, (byte) => ALNUM[byte % ALNUM.length]).join('')}`;
}

export function signatureHeader(secrets, timestamp, body) {
	const signatures = secrets.map(
		(secret) => `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`,
	);
	return [`t=${timestamp}`, ...signatures].join(',');
}

// Deterministic answers so the e2e run can assert on routing
function labelTicket(row) {
	const text = String(row.message ?? JSON.stringify(row));
	const billing = /charge|refund|invoice|paid/i.test(text);
	const bug = /button|error|broken|nothing|crash/i.test(text);
	const topic = billing ? 'Billing' : bug ? 'Bug' : 'Other';
	const topicConfidence = billing || bug ? 0.93 : 0.52;
	return {
		labels: { is_urgent: billing || bug, topic },
		confidence: { is_urgent: 0.96, topic: topicConfidence },
	};
}

function labelWithSpec(spec, row) {
	const labels = {};
	const confidence = {};
	for (const question of spec.questions) {
		const keys = Object.keys(question.criteria ?? {});
		if (question.type === 'noul')
			labels[question.id] = /yes|true|late|broken/i.test(JSON.stringify(row));
		else if (question.type === 'choice') labels[question.id] = keys[0] ?? null;
		else if (question.type === 'score') labels[question.id] = 1;
		else labels[question.id] = null;
		confidence[question.id] = 0.9;
	}
	return { labels, confidence };
}

function result(index, answer) {
	const values = Object.values(answer.confidence);
	const min = values.length > 0 ? Math.min(...values) : null;
	return {
		index,
		status: 'ok',
		labels: answer.labels,
		confidence: answer.confidence,
		min_confidence: min,
		low_confidence: min !== null && min < LOW_CONFIDENCE,
		credits: 1,
		error: null,
	};
}

class HttpError extends Error {
	constructor(status, code, message, extra = {}) {
		super(message);
		this.status = status;
		this.code = code;
		this.extra = extra;
	}
}

function readInputs(body) {
	const keys = ['row', 'rows', 'image_url', 'image_urls', 'image_base64'].filter(
		(key) => body[key] !== undefined,
	);
	if (keys.length !== 1) {
		throw new HttpError(
			400,
			'invalid_request',
			'Send exactly one of row, rows, image_url, image_urls or image_base64',
		);
	}
	const key = keys[0];
	const value = body[key];
	const list = Array.isArray(value) ? value : [value];
	if (list.length < 1 || list.length > MAX_SYNC_ITEMS) {
		throw new HttpError(400, 'invalid_request', `${key}: send 1 to ${MAX_SYNC_ITEMS} items`);
	}
	return { key, list, single: !Array.isArray(value) };
}

function validateSpec(spec) {
	if (!spec || typeof spec !== 'object' || !Array.isArray(spec.questions)) {
		throw new HttpError(400, 'invalid_request', 'spec: expected an object with questions');
	}
	if (spec.questions.length < 1 || spec.questions.length > 8) {
		throw new HttpError(400, 'invalid_request', 'spec.questions: send 1 to 8 questions');
	}
}

export async function startMockServer({ port = 0, host = '127.0.0.1' } = {}) {
	const state = {
		balance: 5000,
		batches: new Map(),
		webhooks: new Map(),
		idempotency: new Map(),
		log: [],
		received: [],
		drops: new Map(),
	};

	function charge(credits) {
		if (credits > state.balance) {
			throw new HttpError(402, 'insufficient_credit', `This needs ${credits} credits`, {
				needed: credits,
				balance: state.balance,
				top_up_url: 'https://batchclassify.com/app/credits',
			});
		}
		state.balance -= credits;
	}

	function labelResponse(labelerId, inputs, answer) {
		const results = inputs.list.map((input, index) => result(index, answer(input)));
		const creditsUsed = results.reduce((sum, item) => sum + item.credits, 0);
		charge(creditsUsed);
		const response = {
			request_id: randomUUID(),
			labeler_id: labelerId,
			results,
			credits_used: creditsUsed,
			balance: state.balance,
		};
		if (inputs.single) {
			const { status, labels, confidence, min_confidence, low_confidence, error } = results[0];
			Object.assign(response, {
				status,
				labels,
				confidence,
				min_confidence,
				low_confidence,
				error,
			});
		}
		return { status: 200, body: response };
	}

	function publicWebhook(hook) {
		const { secret: _secret, ...rest } = hook;
		return rest;
	}

	async function emit({ type, data = {}, tamper = false, extraSecret = false }) {
		const created = Math.floor(Date.now() / 1000);
		const deliveries = [];
		for (const hook of state.webhooks.values()) {
			const wanted = type === 'webhook.test' || hook.events.includes(type);
			if (!hook.enabled || !wanted) continue;

			const body = JSON.stringify({ id: randomUUID(), type, created, data });
			const secrets = extraSecret ? [whsecSecret(), hook.secret] : [hook.secret];
			const header = signatureHeader(secrets, created, body);
			const sent = tamper ? body.replace(/"data":\{/, '"data":{"tampered":true,') : body;
			const response = await fetch(hook.url, {
				method: 'POST',
				redirect: 'manual',
				headers: {
					'content-type': 'application/json',
					'user-agent': 'batchclassify-webhooks/1.0 (+https://batchclassify.com)',
					'Batchclassify-Signature': header,
					'Batchclassify-Event': type,
					'Batchclassify-Delivery': randomUUID(),
				},
				body: sent,
			});
			deliveries.push({
				webhook_id: hook.id,
				status: response.status,
				body: await response.text(),
			});
		}
		return { deliveries };
	}

	async function route(method, path, query, body, headers) {
		if (path === '/__log' && method === 'GET') return { status: 200, body: { log: state.log } };
		if (path === '/__received' && method === 'POST') {
			state.received.push(body);
			return { status: 200, body: { ok: true } };
		}
		if (path === '/__received' && method === 'GET') {
			return { status: 200, body: { received: state.received } };
		}
		if (path === '/__webhooks' && method === 'GET') {
			return { status: 200, body: { webhooks: [...state.webhooks.values()].map(publicWebhook) } };
		}
		if (path === '/__emit' && method === 'POST') return { status: 200, body: await emit(body) };
		if (path === '/__drop' && method === 'POST') {
			state.drops.set(body.path, Number(body.count ?? 1));
			return { status: 200, body: { ok: true } };
		}

		if (headers.authorization !== `Bearer ${MOCK_API_KEY}`) {
			throw new HttpError(401, 'invalid_api_key', 'This API key is invalid or was revoked');
		}

		if (method === 'GET' && path === '/v1/me') {
			return {
				status: 200,
				body: {
					account_id: '11111111-2222-4333-8444-555555555555',
					email: 'e2e@example.com',
					balance_credits: state.balance,
					plan: 'none',
					plan_status: null,
					top_up_url: 'https://batchclassify.com/app/credits',
					key: {
						id: '22222222-3333-4444-8555-666666666666',
						name: 'n8n e2e',
						prefix: MOCK_API_KEY.slice(0, 12),
						monthly_credit_cap: null,
						credits_this_month: 5000 - state.balance,
					},
				},
			};
		}

		if (method === 'GET' && path === '/v1/labelers')
			return { status: 200, body: { labelers: LABELERS } };

		const labelerMatch = path.match(/^\/v1\/labelers\/([^/]+)(\/label)?$/);
		if (labelerMatch) {
			const labeler = LABELERS.find((candidate) => candidate.id === labelerMatch[1]);
			if (!labeler) throw new HttpError(404, 'not_found', 'Labeler not found');
			if (method === 'GET' && !labelerMatch[2]) return { status: 200, body: labeler };
			if (method === 'POST' && labelerMatch[2]) {
				const inputs = readInputs(body);
				const wantsImages = inputs.key.startsWith('image');
				if (wantsImages !== (labeler.kind === 'images')) {
					throw new HttpError(
						400,
						'invalid_request',
						`This labeler takes ${labeler.kind === 'images' ? 'images' : 'rows'}`,
					);
				}
				const answer = wantsImages
					? () => ({ labels: { damaged: true }, confidence: { damaged: 0.88 } })
					: labelTicket;
				return labelResponse(labeler.id, inputs, answer);
			}
		}

		if (method === 'POST' && path === '/v1/label') {
			validateSpec(body.spec);
			const inputs = readInputs(body);
			return labelResponse(null, inputs, (row) => labelWithSpec(body.spec, row));
		}

		if (method === 'POST' && path === '/v1/batches') {
			if ((body.labeler_id === undefined) === (body.spec === undefined)) {
				throw new HttpError(400, 'invalid_request', 'Send either labeler_id or spec');
			}
			if ((body.rows === undefined) === (body.source_url === undefined)) {
				throw new HttpError(400, 'invalid_request', 'Send either rows or source_url');
			}
			if (body.spec !== undefined) validateSpec(body.spec);
			const rowsTotal = Array.isArray(body.rows) ? body.rows.length : 100;
			charge(rowsTotal);
			const batch = {
				id: randomUUID(),
				status: 'queued',
				name: body.name ?? 'API batch',
				labeler_id: body.labeler_id ?? null,
				rows_total: rowsTotal,
				rows_done: 0,
				rows_ok: 0,
				rows_failed: 0,
				progress: 0,
				credits_charged: rowsTotal,
				credits_refunded: 0,
				error: null,
				created_at: new Date().toISOString(),
				started_at: null,
				finished_at: null,
				summary: null,
				results: null,
			};
			state.batches.set(batch.id, batch);
			return { status: 202, body: batch };
		}

		if (method === 'GET' && path === '/v1/batches') {
			const all = [...state.batches.values()].reverse();
			const limit = Math.min(Math.max(Number(query.get('limit') ?? 20), 1), 100);
			const start = query.get('cursor') ? Number(query.get('cursor')) : 0;
			const page = all.slice(start, start + limit);
			const next = start + limit < all.length ? String(start + limit) : null;
			return { status: 200, body: { batches: page, next_cursor: next } };
		}

		const batchMatch = path.match(/^\/v1\/batches\/([^/]+)(\/cancel)?$/);
		if (batchMatch) {
			const batch = state.batches.get(batchMatch[1]);
			if (!batch) throw new HttpError(404, 'not_found', 'Batch not found');
			if (method === 'GET' && !batchMatch[2]) return { status: 200, body: batch };
			if (method === 'POST' && batchMatch[2]) {
				if (batch.status === 'queued' || batch.status === 'running') {
					batch.status = 'canceled';
					batch.finished_at = new Date().toISOString();
					batch.credits_refunded = batch.credits_charged;
					state.balance += batch.credits_charged;
				}
				return { status: 200, body: batch };
			}
		}

		if (method === 'POST' && path === '/v1/webhooks') {
			if (typeof body.url !== 'string' || !/^https?:\/\//.test(body.url)) {
				throw new HttpError(400, 'invalid_request', 'url: must be a public https URL');
			}
			const events = body.events ?? EVENTS;
			if (
				!Array.isArray(events) ||
				events.length === 0 ||
				events.some((event) => !EVENTS.includes(event))
			) {
				throw new HttpError(400, 'invalid_request', 'events: unknown event');
			}
			if (state.webhooks.size >= MAX_WEBHOOKS) {
				throw new HttpError(409, 'limit_reached', `You can have up to ${MAX_WEBHOOKS} webhooks`);
			}
			const hook = {
				id: randomUUID(),
				url: body.url,
				events,
				description: body.description ?? '',
				min_confidence: body.min_confidence ?? LOW_CONFIDENCE,
				enabled: true,
				disabled_reason: null,
				created_at: new Date().toISOString(),
				secret: whsecSecret(),
			};
			state.webhooks.set(hook.id, hook);
			return { status: 201, body: hook };
		}

		if (method === 'GET' && path === '/v1/webhooks') {
			return { status: 200, body: { webhooks: [...state.webhooks.values()].map(publicWebhook) } };
		}

		const webhookMatch = path.match(/^\/v1\/webhooks\/([^/]+)$/);
		if (webhookMatch && method === 'DELETE') {
			if (!state.webhooks.delete(webhookMatch[1]))
				throw new HttpError(404, 'not_found', 'Webhook not found');
			return { status: 204, body: null };
		}

		throw new HttpError(404, 'not_found', 'Not found');
	}

	const server = createServer(async (request, response) => {
		const url = new URL(request.url, 'http://mock');
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const raw = Buffer.concat(chunks).toString('utf8');
		const requestId = randomUUID();

		let body = {};
		let outcome;
		try {
			body = raw ? JSON.parse(raw) : {};
			const idempotencyKey = request.headers['idempotency-key'];
			const replayKey = idempotencyKey
				? `${request.method} ${url.pathname} ${idempotencyKey}`
				: null;
			const replay = replayKey ? state.idempotency.get(replayKey) : undefined;
			if (replay) {
				outcome = { ...replay, replayed: true };
			} else {
				outcome = await route(
					request.method,
					url.pathname,
					url.searchParams,
					body,
					request.headers,
				);
				if (replayKey && outcome.status < 500) state.idempotency.set(replayKey, outcome);
			}
		} catch (error) {
			const known = error instanceof HttpError;
			outcome = {
				status: known ? error.status : 500,
				body: {
					error: known ? error.code : 'internal',
					message: error.message,
					...(known ? error.extra : {}),
				},
			};
		}

		if (!url.pathname.startsWith('/__')) {
			state.log.push({
				method: request.method,
				path: url.pathname,
				query: url.search,
				idempotency_key: request.headers['idempotency-key'] ?? null,
				body,
				status: outcome.status,
				replayed: outcome.replayed === true,
			});
		}

		// We hang up after doing the work, like a connection that dies before the answer arrives
		const dropsLeft = state.drops.get(url.pathname) ?? 0;
		if (dropsLeft > 0 && !outcome.replayed) {
			state.drops.set(url.pathname, dropsLeft - 1);
			request.socket.destroy();
			return;
		}

		const headers = { 'x-request-id': requestId };
		if (outcome.replayed) headers['idempotent-replayed'] = 'true';
		if (outcome.body === null) {
			response.writeHead(outcome.status, headers).end();
			return;
		}
		headers['content-type'] = 'application/json; charset=utf-8';
		response.writeHead(outcome.status, headers).end(JSON.stringify(outcome.body));
	});

	await new Promise((resolve) => server.listen(port, host, resolve));
	const address = server.address();
	return {
		url: `http://${host}:${address.port}`,
		state,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const mock = await startMockServer({ port: Number(process.env.PORT ?? 4010) });
	console.log(`batchclassify mock API on ${mock.url} (key ${MOCK_API_KEY})`);
}
