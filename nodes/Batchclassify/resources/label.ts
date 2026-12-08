import { randomUUID } from 'crypto';
import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
	NodeApiError,
} from 'n8n-workflow';
import { NodeOperationError, sleep } from 'n8n-workflow';

import { MAX_IMAGE_BASE64_CHARS, MAX_ITEMS_PER_REQUEST } from '../constants';
import { labelerLocator, rowDataFields, specField } from '../fields';
import {
	createLabelerLookup,
	getLabelerId,
	parseSpec,
	readRow,
	specFields,
	type LabelerLookup,
} from '../rows';
import { apiError, apiRequest, idempotencyKey, toNodeError } from '../transport';

const show = { resource: ['label'] };

export const labelProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show },
		options: [
			{
				name: 'Label With Inline Spec',
				value: 'labelWithSpec',
				action: 'Label a row or image with an inline spec',
				description: 'Ask questions you write right here, no saved labeler needed',
			},
			{
				name: 'Label With Labeler',
				value: 'labelWithLabeler',
				action: 'Label a row or image with a labeler',
				description: 'Use a labeler you built in batchclassify',
			},
		],
		default: 'labelWithLabeler',
	},
	labelerLocator({ show: { ...show, operation: ['labelWithLabeler'] } }),
	specField({ show: { ...show, operation: ['labelWithSpec'] } }),
	{
		displayName: 'Input',
		name: 'input',
		type: 'options',
		default: 'row',
		displayOptions: { show },
		options: [
			{ name: 'Image', value: 'image', description: 'For image labelers' },
			{ name: 'Row', value: 'row', description: 'For table labelers' },
		],
	},
	{
		displayName: 'Image Source',
		name: 'imageSource',
		type: 'options',
		default: 'url',
		displayOptions: { show: { ...show, input: ['image'] } },
		options: [
			{ name: 'Binary File', value: 'binary', description: 'An image file from a previous node' },
			{ name: 'URL', value: 'url', description: 'A public https link to the image' },
		],
	},
	{
		displayName: 'Image URL',
		name: 'imageUrl',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. https://example.com/photo.jpg',
		displayOptions: { show: { ...show, input: ['image'], imageSource: ['url'] } },
	},
	{
		displayName: 'Input Binary Field',
		name: 'binaryPropertyName',
		type: 'string',
		required: true,
		default: 'data',
		hint: 'The name of the input binary field that holds the image',
		displayOptions: { show: { ...show, input: ['image'], imageSource: ['binary'] } },
	},
	...rowDataFields({ show: { ...show, input: ['row'] } }),
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show },
		options: [
			{
				displayName: 'Batch Size',
				name: 'batchSize',
				type: 'number',
				default: MAX_ITEMS_PER_REQUEST,
				typeOptions: { minValue: 1, maxValue: MAX_ITEMS_PER_REQUEST },
				description: 'How many items to send per request',
			},
			{
				displayName: 'Include Input Fields',
				name: 'includeInput',
				type: 'boolean',
				default: true,
				description: 'Whether to keep the fields of the input item next to the labels',
			},
			{
				displayName: 'Include Raw Response',
				name: 'includeRaw',
				type: 'boolean',
				default: false,
				description: 'Whether to add the full API result under "raw"',
			},
		],
	},
];

type InputKind = 'row' | 'image_url' | 'image_base64';

interface PendingItem {
	itemIndex: number;
	path: string;
	spec?: IDataObject;
	kind: InputKind;
	groupKey: string;
	row?: IDataObject;
	imageUrl?: string;
	binaryProperty?: string;
}

interface LabelResult {
	index: number;
	status: 'ok' | 'failed';
	labels: IDataObject;
	confidence: IDataObject;
	min_confidence: number | null;
	low_confidence: boolean;
	credits: number;
	error: string | null;
}

interface ResponseMeta {
	request_id: string | null;
	labeler_id: string | null;
	credits_used: number | null;
	balance: number | null;
}

interface Labeled {
	result: LabelResult;
	meta: ResponseMeta;
}

type Outcome = Labeled | NodeApiError | NodeOperationError;

const PARALLEL_REQUESTS = 4;
const LABEL_TIMEOUT_MS = 120000;
const RETRY_PAUSE_MS = 2000;
const TRANSIENT_ERRORS = new Set([
	'This row took too long to label',
	'Labeling is unavailable right now, try again in a minute',
	'This image took too long to fetch',
	"We couldn't process this image, try again",
	'This row could not be labeled',
]);

export async function executeLabel(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
	const items = this.getInputData();
	const node = this.getNode();
	const operation = this.getNodeParameter('operation', 0) as string;
	const options = this.getNodeParameter('options', 0, {}) as {
		batchSize?: number;
		includeInput?: boolean;
		includeRaw?: boolean;
	};
	const batchSize = Math.min(
		Math.max(Math.floor(options.batchSize ?? MAX_ITEMS_PER_REQUEST), 1),
		MAX_ITEMS_PER_REQUEST,
	);
	const continueOnFail = this.continueOnFail();
	const scope = this.getExecutionId() || randomUUID();
	const lookupLabeler = createLabelerLookup(this);

	// We validate every item before sending anything, so a bad item never costs credits for the rest
	const outcomes = new Map<number, Outcome>();
	const pending: PendingItem[] = [];
	for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
		try {
			pending.push(await prepareItem.call(this, itemIndex, operation, lookupLabeler));
		} catch (error) {
			const nodeError = toNodeError(node, error, itemIndex);
			if (!continueOnFail) throw nodeError;
			outcomes.set(itemIndex, nodeError);
		}
	}

	await runPool(chunkItems(pending, batchSize), PARALLEL_REQUESTS, async (chunk) => {
		try {
			for (const [itemIndex, labeled] of await labelChunk.call(this, chunk, scope)) {
				outcomes.set(itemIndex, labeled);
			}
		} catch (error) {
			for (const item of chunk)
				outcomes.set(item.itemIndex, toNodeError(node, error, item.itemIndex));
		}
	});

	const includeInput = options.includeInput !== false;
	const includeRaw = options.includeRaw === true;
	const output: INodeExecutionData[] = [];
	for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
		const outcome =
			outcomes.get(itemIndex) ??
			new NodeOperationError(node, 'batchclassify sent no result for this item', { itemIndex });
		const base: IDataObject = includeInput ? { ...items[itemIndex].json } : {};

		if (outcome instanceof Error) {
			if (!continueOnFail) throw outcome;
			output.push({
				json: { ...base, status: 'failed', error: outcome.message },
				error: outcome,
				pairedItem: { item: itemIndex },
			});
			continue;
		}

		const { result, meta } = outcome;
		const json: IDataObject = {
			...base,
			status: result.status,
			labels: result.labels,
			confidence: result.confidence,
			min_confidence: result.min_confidence,
			low_confidence: result.low_confidence,
			credits_used: result.credits,
			request_id: meta.request_id,
			labeler_id: meta.labeler_id,
			balance: meta.balance,
		};
		if (includeRaw) json.raw = { ...meta, result } as unknown as IDataObject;

		if (result.status === 'failed') {
			const error = new NodeOperationError(
				node,
				`batchclassify could not label this item: ${result.error}`,
				{
					itemIndex,
					description:
						result.error !== null && TRANSIENT_ERRORS.has(result.error)
							? 'This is usually temporary; run it again in a minute'
							: undefined,
				},
			);
			if (!continueOnFail) throw error;
			output.push({
				json: { ...json, error: result.error },
				error,
				pairedItem: { item: itemIndex },
			});
			continue;
		}

		output.push({ json, pairedItem: { item: itemIndex } });
	}

	return [output];
}

async function prepareItem(
	this: IExecuteFunctions,
	itemIndex: number,
	operation: string,
	lookupLabeler: LabelerLookup,
): Promise<PendingItem> {
	const node = this.getNode();
	let path: string;
	let target: string;
	let spec: IDataObject | undefined;
	let readFields: () => Promise<string[] | null>;

	if (operation === 'labelWithSpec') {
		const parsed = parseSpec(node, this.getNodeParameter('spec', itemIndex), itemIndex);
		spec = parsed;
		path = '/v1/label';
		target = `spec:${JSON.stringify(parsed)}`;
		readFields = async () => specFields(parsed);
	} else {
		const labelerId = getLabelerId(this, itemIndex);
		path = `/v1/labelers/${encodeURIComponent(labelerId)}/label`;
		target = `labeler:${labelerId}`;
		readFields = async () => (await lookupLabeler(labelerId, itemIndex)).input_fields;
	}

	const input = this.getNodeParameter('input', itemIndex) as string;
	if (input === 'image') {
		const source = this.getNodeParameter('imageSource', itemIndex) as string;
		if (source === 'binary') {
			const binaryProperty = this.getNodeParameter('binaryPropertyName', itemIndex) as string;
			this.helpers.assertBinaryData(itemIndex, binaryProperty);
			return {
				itemIndex,
				path,
				spec,
				kind: 'image_base64',
				binaryProperty,
				groupKey: `${target}|image_base64|${itemIndex}`,
			};
		}
		const imageUrl = String(this.getNodeParameter('imageUrl', itemIndex)).trim();
		if (!/^https:\/\//i.test(imageUrl)) {
			throw new NodeOperationError(node, 'The image URL must start with https://', { itemIndex });
		}
		return { itemIndex, path, spec, kind: 'image_url', imageUrl, groupKey: `${target}|image_url` };
	}

	const mode = this.getNodeParameter('rowData', itemIndex) as string;
	const fields = mode === 'autoMap' ? await readFields() : null;
	const row = readRow(this, itemIndex, fields);
	return { itemIndex, path, spec, kind: 'row', row, groupKey: `${target}|row` };
}

function chunkItems(items: PendingItem[], size: number): PendingItem[][] {
	const groups = new Map<string, PendingItem[]>();
	for (const item of items) {
		const group = groups.get(item.groupKey);
		if (group) group.push(item);
		else groups.set(item.groupKey, [item]);
	}
	const chunks: PendingItem[][] = [];
	for (const group of groups.values()) {
		for (let start = 0; start < group.length; start += size)
			chunks.push(group.slice(start, start + size));
	}
	return chunks;
}

async function runPool<T>(
	tasks: T[],
	concurrency: number,
	worker: (task: T) => Promise<void>,
): Promise<void> {
	let next = 0;
	const lanes = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
		while (next < tasks.length) await worker(tasks[next++]);
	});
	await Promise.all(lanes);
}

async function labelChunk(
	this: IExecuteFunctions,
	chunk: PendingItem[],
	scope: string,
): Promise<Map<number, Labeled>> {
	const labeled = await sendChunk.call(this, chunk, scope, 0);

	// Rows that hit a temporary failure get one more try in a fresh request
	const retry = chunk.filter((item) => {
		const error = labeled.get(item.itemIndex)?.result.error;
		return typeof error === 'string' && TRANSIENT_ERRORS.has(error);
	});
	if (retry.length === 0) return labeled;

	await sleep(RETRY_PAUSE_MS);
	try {
		for (const [itemIndex, second] of await sendChunk.call(this, retry, scope, 1)) {
			labeled.set(itemIndex, second);
		}
	} catch {
		// The first answers stand when the retry itself fails
	}
	return labeled;
}

async function sendChunk(
	this: IExecuteFunctions,
	chunk: PendingItem[],
	scope: string,
	round: number,
): Promise<Map<number, Labeled>> {
	const first = chunk[0];
	const body = await buildBody.call(this, chunk);
	const key = idempotencyKey(scope, [
		this.getNode().id,
		first.path,
		String(round),
		chunk.map((item) => item.itemIndex).join(','),
		JSON.stringify(body),
	]);

	const response = await apiRequest.call(this, {
		method: 'POST',
		path: first.path,
		body,
		idempotencyKey: key,
		timeoutMs: LABEL_TIMEOUT_MS,
		itemIndex: first.itemIndex,
		acceptStatuses: [422],
	});

	// A 422 means every input was rejected; it still carries one result per input
	const results = response.body.results;
	if (!Array.isArray(results)) {
		throw apiError(
			this.getNode(),
			response.statusCode,
			response.body,
			response.requestId,
			first.itemIndex,
		);
	}

	const meta: ResponseMeta = {
		request_id: stringOrNull(response.body.request_id) ?? response.requestId ?? null,
		labeler_id: stringOrNull(response.body.labeler_id),
		credits_used: numberOrNull(response.body.credits_used),
		balance: numberOrNull(response.body.balance),
	};
	const labeled = new Map<number, Labeled>();
	for (const result of results as LabelResult[]) {
		const item = chunk[result.index];
		if (item) labeled.set(item.itemIndex, { result, meta });
	}
	return labeled;
}

async function buildBody(this: IExecuteFunctions, chunk: PendingItem[]): Promise<IDataObject> {
	const first = chunk[0];
	const body: IDataObject = first.spec ? { spec: first.spec } : {};

	if (first.kind === 'image_base64') {
		body.image_base64 = await readImage.call(this, first);
	} else if (first.kind === 'image_url') {
		if (chunk.length === 1) body.image_url = first.imageUrl;
		else body.image_urls = chunk.map((item) => item.imageUrl as string);
	} else if (chunk.length === 1) {
		body.row = first.row;
	} else {
		body.rows = chunk.map((item) => item.row as IDataObject);
	}
	return body;
}

async function readImage(this: IExecuteFunctions, item: PendingItem): Promise<string> {
	const property = item.binaryProperty as string;
	const binary = this.helpers.assertBinaryData(item.itemIndex, property);
	const buffer = await this.helpers.getBinaryDataBuffer(item.itemIndex, property);
	const dataUrl = `data:${binary.mimeType || 'application/octet-stream'};base64,${buffer.toString('base64')}`;
	if (dataUrl.length > MAX_IMAGE_BASE64_CHARS) {
		throw new NodeOperationError(this.getNode(), 'This image is too big to send from n8n', {
			itemIndex: item.itemIndex,
			description: 'Images up to about 12 MB work; host bigger ones and pass an image URL instead',
		});
	}
	return dataUrl;
}

function stringOrNull(value: unknown): string | null {
	return typeof value === 'string' ? value : null;
}

function numberOrNull(value: unknown): number | null {
	return typeof value === 'number' ? value : null;
}
