import assert from 'node:assert/strict';
import { exec, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
	createWriteStream,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { MOCK_API_KEY, TABLE_LABELER_ID, startMockServer } from './mock-server.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const n8nBin = process.env.N8N_BIN ?? 'npx --yes n8n';
const n8nPort = Number(process.env.N8N_E2E_PORT ?? 5688);
const n8nUrl = `http://127.0.0.1:${n8nPort}`;
const work = mkdtempSync(join(tmpdir(), 'bc-n8n-e2e-'));
const credentialId = 'bcE2eCredentials';
const owner = {
	email: 'e2e@example.com',
	firstName: 'E2E',
	lastName: 'Runner',
	password: 'E2e-password-1',
};
const browserId = 'batchclassify-e2e-browser';
const labelPath = `/v1/labelers/${TABLE_LABELER_ID}/label`;

const env = {
	...process.env,
	N8N_USER_FOLDER: work,
	N8N_ENCRYPTION_KEY: 'batchclassify-e2e-encryption-key',
	N8N_PORT: String(n8nPort),
	N8N_LISTEN_ADDRESS: '127.0.0.1',
	N8N_RUNNERS_BROKER_PORT: String(n8nPort + 1),
	WEBHOOK_URL: `${n8nUrl}/`,
	N8N_SECURE_COOKIE: 'false',
	N8N_DIAGNOSTICS_ENABLED: 'false',
	N8N_VERSION_NOTIFICATIONS_ENABLED: 'false',
	N8N_PERSONALIZATION_ENABLED: 'false',
};

let passed = 0;
function ok(name) {
	passed += 1;
	console.log(`ok ${passed} - ${name}`);
}

const execAsync = promisify(exec);

// The mock API lives in this process, so commands must never block its event loop
async function sh(command, cwd = root) {
	try {
		const { stdout } = await execAsync(command, { cwd, env, maxBuffer: 256 * 1024 * 1024 });
		return stdout;
	} catch (error) {
		const output = `${error.stdout ?? ''}\n${error.stderr ?? ''}`
			.trim()
			.split('\n')
			.slice(-60)
			.join('\n');
		throw new Error(`${command} failed with exit code ${error.code}\n${output}`);
	}
}

const n8n = (args) => sh(`${n8nBin} ${args}`);

async function waitFor(description, check, timeoutMs = 30000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
		await delay(250);
	}
}

async function installPackage() {
	await sh('npm run build');
	const tarball = (await sh(`npm pack --silent --pack-destination ${work}`))
		.trim()
		.split('\n')
		.pop();
	const nodesDir = join(work, '.n8n', 'nodes');
	mkdirSync(nodesDir, { recursive: true });
	writeFileSync(
		join(nodesDir, 'package.json'),
		JSON.stringify({ name: 'installed-nodes', private: true }),
	);
	await sh(
		`npm install --no-audit --no-fund --omit=dev --omit=peer ${join(work, tarball)}`,
		nodesDir,
	);
}

async function importFixtures(mockUrl) {
	const credentials = [
		{
			id: credentialId,
			name: 'batchclassify e2e',
			type: 'batchclassifyApi',
			data: { apiKey: MOCK_API_KEY, baseUrl: mockUrl },
		},
	];
	writeFileSync(join(work, 'credentials.json'), JSON.stringify(credentials));
	await n8n(`import:credentials --input=${join(work, 'credentials.json')}`);

	writeFileSync(
		join(work, 'workflows.json'),
		JSON.stringify([operationsWorkflow(), triggerWorkflow(mockUrl)]),
	);
	await n8n(`import:workflow --input=${join(work, 'workflows.json')}`);
}

const credentials = { batchclassifyApi: { id: credentialId, name: 'batchclassify e2e' } };

function bcNode(name, parameters, x, y) {
	return {
		id: randomUUID(),
		name,
		type: 'n8n-nodes-batchclassify.batchclassify',
		typeVersion: 1,
		position: [x, y],
		parameters,
		credentials,
	};
}

function connect(connections, from, to) {
	connections[from] ??= { main: [[]] };
	connections[from].main[0].push({ node: to, type: 'main', index: 0 });
}

// We start from the shipped example so the e2e run also proves it imports and routes
function operationsWorkflow() {
	const workflow = JSON.parse(readFileSync(join(root, 'examples', 'label-and-route.json'), 'utf8'));
	const labeler = { __rl: true, mode: 'id', value: TABLE_LABELER_ID };
	for (const node of workflow.nodes) {
		if (node.type !== 'n8n-nodes-batchclassify.batchclassify') continue;
		node.parameters.labeler = labeler;
		node.credentials = credentials;
	}

	const trigger = "When clicking 'Execute workflow'";
	const split = 'One item per ticket';
	workflow.nodes.push(
		bcNode('Label inline', { resource: 'label', operation: 'labelWithSpec' }, 660, 200),
		bcNode(
			'Create batch',
			{ resource: 'batch', operation: 'create', labeler, batchOptions: { name: 'n8n e2e' } },
			660,
			400,
		),
		bcNode(
			'Get batch',
			{ resource: 'batch', operation: 'get', batchId: '={{ $json.id }}' },
			880,
			400,
		),
		bcNode(
			'Cancel batch',
			{ resource: 'batch', operation: 'cancel', batchId: '={{ $json.id }}' },
			1100,
			400,
		),
		bcNode('List batches', { resource: 'batch', operation: 'getAll', limit: 10 }, 1320, 400),
		bcNode('Account', { resource: 'account', operation: 'get' }, 220, 600),
		bcNode('Labelers', { resource: 'labeler', operation: 'getAll', returnAll: true }, 220, 800),
		bcNode('Get labeler', { resource: 'labeler', operation: 'get', labeler }, 220, 1000),
	);
	connect(workflow.connections, split, 'Label inline');
	connect(workflow.connections, split, 'Create batch');
	connect(workflow.connections, 'Create batch', 'Get batch');
	connect(workflow.connections, 'Get batch', 'Cancel batch');
	connect(workflow.connections, 'Cancel batch', 'List batches');
	connect(workflow.connections, trigger, 'Account');
	connect(workflow.connections, trigger, 'Labelers');
	connect(workflow.connections, trigger, 'Get labeler');

	return { ...workflow, id: 'bcE2eOpsWorkflow', active: false };
}

function triggerWorkflow(mockUrl) {
	return {
		id: 'bcE2eTriggerFlow',
		name: 'batchclassify e2e trigger',
		active: false,
		nodes: [
			{
				id: randomUUID(),
				name: 'batchclassify Trigger',
				type: 'n8n-nodes-batchclassify.batchclassifyTrigger',
				typeVersion: 1,
				position: [0, 0],
				webhookId: randomUUID(),
				parameters: { events: ['label.low_confidence', 'batch.completed'], minConfidence: 0.8 },
				credentials,
			},
			{
				id: randomUUID(),
				name: 'Forward',
				type: 'n8n-nodes-base.httpRequest',
				typeVersion: 4.2,
				position: [220, 0],
				parameters: {
					method: 'POST',
					url: `${mockUrl}/__received`,
					sendBody: true,
					specifyBody: 'json',
					jsonBody: '={{ JSON.stringify($json) }}',
					options: {},
				},
			},
		],
		connections: {
			'batchclassify Trigger': { main: [[{ node: 'Forward', type: 'main', index: 0 }]] },
		},
		settings: { executionOrder: 'v1' },
	};
}

function parseRun(output) {
	const start = output.search(/^\{$/m);
	const end = output.indexOf('\n}', start);
	assert.ok(start >= 0 && end > start, `n8n execute printed no run data:\n${output.slice(-2000)}`);

	// More log lines can follow the run data, so we cut at its closing brace
	return JSON.parse(output.slice(start, end + 2));
}

function outputOf(run, name, branch = 0) {
	const task = run.data.resultData.runData[name]?.[0];
	assert.ok(task, `${name} did not run`);
	assert.equal(task.executionStatus, 'success', `${name} failed: ${JSON.stringify(task.error)}`);
	return (task.data.main[branch] ?? []).map((item) => item.json);
}

async function checkOperations(mock) {
	// The first label call does its work, then the connection dies before the answer arrives
	mock.state.drops.set(labelPath, 1);
	const balanceBefore = mock.state.balance;

	const run = parseRun(await n8n('execute --id=bcE2eOpsWorkflow --rawOutput'));
	assert.equal(run.status, 'success', JSON.stringify(run.data.resultData.error));
	ok('operations workflow runs in n8n');

	const labeled = outputOf(run, 'Label ticket');
	assert.deepEqual(
		labeled.map((item) => item.ticket_id),
		[101, 102, 103],
	);
	assert.deepEqual(labeled[0].labels, { is_urgent: true, topic: 'Billing' });
	assert.equal(labeled[0].min_confidence, 0.93);
	assert.equal(labeled[0].credits_used, 1);
	assert.equal(typeof labeled[0].request_id, 'string');
	ok('Label With Labeler maps message, returns flat labels and confidence');

	assert.deepEqual(
		outputOf(run, 'Send to human review').map((item) => item.ticket_id),
		[103],
	);
	assert.deepEqual(
		outputOf(run, 'Auto-route').map((item) => item.ticket_id),
		[101, 102],
	);
	ok('IF on min_confidence < 0.75 routes the unsure ticket to review');

	const labelCalls = mock.state.log.filter(
		(entry) => entry.method === 'POST' && entry.path === labelPath,
	);
	assert.equal(labelCalls.length, 2, 'expected the dropped call plus one retry');
	assert.equal(labelCalls[0].body.rows.length, 3, 'three items go out as one micro-batch');
	assert.deepEqual(labelCalls[0].body.rows[0], {
		message: 'I was charged twice this month, please refund one',
	});
	assert.match(labelCalls[0].idempotency_key, /^n8n:/);
	assert.equal(labelCalls[1].idempotency_key, labelCalls[0].idempotency_key);
	assert.equal(labelCalls[1].replayed, true);
	ok('a dropped connection is retried with the same Idempotency-Key and replayed');

	const inline = outputOf(run, 'Label inline');
	assert.equal(inline.length, 3);
	assert.deepEqual(Object.keys(inline[0].labels).sort(), ['is_urgent', 'topic']);
	const inlineCalls = mock.state.log.filter((entry) => entry.path === '/v1/label');
	assert.equal(inlineCalls.length, 1);
	assert.equal(inlineCalls[0].body.spec.questions.length, 2);
	assert.equal(inlineCalls[0].body.rows.length, 3);
	ok('Label With Inline Spec sends the spec and one micro-batch');

	const [created] = outputOf(run, 'Create batch');
	assert.equal(created.status, 'queued');
	assert.equal(created.rows_total, 3);
	const batchCall = mock.state.log.find(
		(entry) => entry.method === 'POST' && entry.path === '/v1/batches',
	);
	assert.equal(batchCall.body.labeler_id, TABLE_LABELER_ID);
	assert.equal(batchCall.body.name, 'n8n e2e');
	assert.equal(batchCall.body.rows.length, 3);
	assert.match(batchCall.idempotency_key, /^n8n:/);
	assert.equal(outputOf(run, 'Get batch')[0].id, created.id);
	assert.equal(outputOf(run, 'Cancel batch')[0].status, 'canceled');
	assert.ok(outputOf(run, 'List batches').some((batch) => batch.id === created.id));
	ok('Batch create from items, get, cancel and list');

	const [account] = outputOf(run, 'Account');
	assert.equal(account.email, 'e2e@example.com');
	assert.equal(typeof account.balance_credits, 'number');
	assert.equal(outputOf(run, 'Labelers').length, 2);
	assert.equal(outputOf(run, 'Get labeler')[0].id, TABLE_LABELER_ID);
	ok('Account get, Labeler get and get many');

	// 3 labeled rows charged once despite the retry, 3 inline rows, and the canceled batch refunded
	assert.equal(balanceBefore - mock.state.balance, 6);
	ok('credits charged exactly once per row');
}

function startN8n(logName, extraEnv = {}) {
	const log = createWriteStream(join(work, logName));
	const child = spawn(`${n8nBin} start`, {
		cwd: root,
		env: { ...env, ...extraEnv },
		shell: true,
		detached: true,
	});
	child.stdout.pipe(log);
	child.stderr.pipe(log);
	return child;
}

// The shell wrapper dies on SIGTERM at once while n8n is still shutting down, so we watch the whole group
async function groupAlive(pgid) {
	const { stdout } = await execAsync('ps -A -o pgid=,stat=');
	return stdout.split('\n').some((line) => {
		const [group, stat] = line.trim().split(/\s+/);
		return Number(group) === pgid && !stat.startsWith('Z');
	});
}

async function stopN8n(child) {
	if (!(await groupAlive(child.pid))) return;
	process.kill(-child.pid, 'SIGTERM');
	const deadline = Date.now() + 20000;
	while ((await groupAlive(child.pid)) && Date.now() < deadline) await delay(250);
	if (!(await groupAlive(child.pid))) return;
	process.kill(-child.pid, 'SIGKILL');
	await waitFor('n8n to exit after SIGKILL', async () => !(await groupAlive(child.pid)));
}

// The plain health check answers before the REST routes exist, readiness waits for them
async function waitForN8n() {
	await waitFor(
		'n8n to be ready',
		async () => (await fetch(`${n8nUrl}/healthz/readiness`).catch(() => null))?.ok === true,
		120000,
	);
}

class Rest {
	cookie = '';

	async call(method, path, body) {
		const response = await fetch(`${n8nUrl}/rest${path}`, {
			method,
			headers: { 'content-type': 'application/json', 'browser-id': browserId, cookie: this.cookie },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const setCookie = response.headers.get('set-cookie');
		const auth = setCookie?.match(/n8n-auth=[^;]+/);
		if (auth) this.cookie = auth[0];
		const text = await response.text();
		if (!response.ok)
			throw new Error(`${method} /rest${path} answered ${response.status}: ${text.slice(0, 500)}`);
		return text ? JSON.parse(text) : {};
	}

	async login() {
		await this.call('POST', '/login', {
			emailOrLdapLoginId: owner.email,
			password: owner.password,
		});
	}
}

async function emit(mock, event) {
	const response = await fetch(`${mock.url}/__emit`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(event),
	});
	return (await response.json()).deliveries;
}

async function checkTrigger(mock) {
	const webhookCalls = () =>
		mock.state.log.filter((entry) => entry.path.startsWith('/v1/webhooks'));
	let n8nProcess = startN8n('n8n-1.log');
	try {
		await waitForN8n();
		const rest = new Rest();
		await rest.call('POST', '/owner/setup', owner);
		await rest.login();

		const { data: workflow } = await rest.call('GET', '/workflows/bcE2eTriggerFlow');
		await rest.call('POST', '/workflows/bcE2eTriggerFlow/activate', {
			versionId: workflow.versionId,
		});
		const created = await waitFor('the webhook registration', () =>
			webhookCalls().find((entry) => entry.method === 'POST'),
		);
		const triggerNode = workflow.nodes.find((node) => node.type.endsWith('batchclassifyTrigger'));
		assert.equal(created.body.url, `${n8nUrl}/webhook/${triggerNode.webhookId}/webhook`);
		assert.deepEqual(created.body.events, ['batch.completed', 'label.low_confidence']);
		assert.equal(created.body.min_confidence, 0.8);
		assert.equal(created.body.description, 'n8n: batchclassify e2e trigger');
		assert.equal(mock.state.webhooks.size, 1);
		const [hookId] = mock.state.webhooks.keys();
		ok('activating the trigger registers a batchclassify webhook');

		const completed = { id: randomUUID(), status: 'completed', rows_total: 3, rows_ok: 3 };
		const [good] = await emit(mock, { type: 'batch.completed', data: completed });
		assert.equal(good.status, 200);
		const received = await waitFor(
			'the workflow to forward the event',
			() => mock.state.received[0],
		);
		assert.equal(received.event, 'batch.completed');
		assert.equal(received.id, completed.id);
		assert.equal(received.rows_ok, 3);
		assert.equal(typeof received.event_id, 'string');
		ok('a signed batch.completed event starts the workflow with flat batch fields');

		const [tampered] = await emit(mock, { type: 'batch.completed', data: completed, tamper: true });
		assert.equal(tampered.status, 401);
		ok('a tampered event is rejected with 401');

		const [rotated] = await emit(mock, {
			type: 'label.low_confidence',
			data: { request_id: randomUUID(), index: 0, min_confidence: 0.6, threshold: 0.8 },
			extraSecret: true,
		});
		assert.equal(rotated.status, 200);
		await waitFor('the second forwarded event', () => mock.state.received[1]);
		assert.equal(mock.state.received[1].event, 'label.low_confidence');
		ok('an event signed during secret rotation is accepted');

		const [sample] = await emit(mock, {
			type: 'webhook.test',
			data: { sample_of: 'batch.completed' },
		});
		assert.equal(sample.status, 200);
		await delay(1500);
		assert.equal(mock.state.received.length, 2);
		ok('app test sends do not run active workflows');

		// n8n 2.x keeps webhooks registered across restarts, so the stored secret must survive
		await stopN8n(n8nProcess);
		n8nProcess = startN8n('n8n-2.log');
		await waitForN8n();
		const [afterRestart] = await emit(mock, { type: 'batch.completed', data: completed });
		assert.equal(afterRestart.status, 200);
		await waitFor('the forwarded event after restart', () => mock.state.received[2]);
		assert.equal(webhookCalls().filter((entry) => entry.method === 'POST').length, 1);
		ok('after an n8n restart the webhook is kept and still verifies');

		// n8n 1.x re-checks every webhook at startup, which must reuse the hook instead of adding one
		const listsBefore = webhookCalls().filter((entry) => entry.method === 'GET').length;
		await stopN8n(n8nProcess);
		n8nProcess = startN8n('n8n-3.log', { N8N_USE_WORKFLOW_PUBLICATION_SERVICE: 'false' });
		await waitForN8n();
		await waitFor(
			'the startup webhook check',
			() => webhookCalls().filter((entry) => entry.method === 'GET').length > listsBefore,
		);
		assert.equal(webhookCalls().filter((entry) => entry.method === 'POST').length, 1);
		const [afterCheck] = await emit(mock, { type: 'batch.completed', data: completed });
		assert.equal(afterCheck.status, 200);
		await waitFor('the forwarded event after the startup check', () => mock.state.received[3]);
		ok('a startup checkExists finds the existing webhook and keeps it');

		const again = new Rest();
		await again.login();
		await again.call('POST', '/workflows/bcE2eTriggerFlow/deactivate', {});
		await waitFor('the webhook removal', () =>
			webhookCalls().find(
				(entry) => entry.method === 'DELETE' && entry.path === `/v1/webhooks/${hookId}`,
			),
		);
		assert.equal(mock.state.webhooks.size, 0);
		ok('deactivating the trigger deletes the batchclassify webhook');
	} finally {
		await stopN8n(n8nProcess);
	}
}

function logTail(name) {
	try {
		return readFileSync(join(work, name), 'utf8').split('\n').slice(-40).join('\n');
	} catch {
		return '(no log)';
	}
}

async function main() {
	const mock = await startMockServer();
	try {
		await installPackage();
		ok('package builds, packs and installs into n8n');
		await importFixtures(mock.url);
		await checkOperations(mock);
		await checkTrigger(mock);
	} finally {
		await mock.close();
	}
	console.log(`\nall ${passed} e2e checks passed`);
	if (process.env.KEEP_E2E === '1') console.log(`kept ${work}`);
	else rmSync(work, { recursive: true, force: true });
}

main().catch((error) => {
	console.error(`\nnot ok - ${error.stack ?? error}`);
	for (const name of ['n8n-1.log', 'n8n-2.log', 'n8n-3.log'])
		console.error(`\n--- ${name} ---\n${logTail(name)}`);
	console.error(`\nEverything is kept in ${work}`);
	process.exit(1);
});
