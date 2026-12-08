import { randomUUID } from 'crypto';
import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { MAX_BATCH_BODY_BYTES, MAX_BATCH_ROWS } from '../constants';
import { labelerLocator, rowDataFields, specField } from '../fields';
import { perItem } from '../perItem';
import { createLabelerLookup, getLabelerId, parseSpec, readRow, specFields } from '../rows';
import { apiRequest, idempotencyKey, toNodeError } from '../transport';

const show = { resource: ['batch'] };
const create = { ...show, operation: ['create'] };
const getAll = { ...show, operation: ['getAll'] };

export const batchProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show },
		options: [
			{
				name: 'Cancel',
				value: 'cancel',
				action: 'Cancel a batch',
				description: 'Stop a batch; rows it has not labeled are refunded',
			},
			{
				name: 'Create',
				value: 'create',
				action: 'Create a batch',
				description: 'Label up to 100,000 rows in the background',
			},
			{
				name: 'Get',
				value: 'get',
				action: 'Get a batch',
				description: 'Get status, progress and result download links',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				action: 'Get many batches',
				description: 'List your batches, newest first',
			},
		],
		default: 'create',
	},
	{
		displayName: 'Batch ID',
		name: 'batchId',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. 2d7e8a4c-1b3f-4e6a-9c5d-7f8e9a0b1c2d',
		displayOptions: { show: { ...show, operation: ['get', 'cancel'] } },
	},
	{
		displayName: 'Labeling With',
		name: 'labelingWith',
		type: 'options',
		default: 'labeler',
		displayOptions: { show: create },
		options: [
			{ name: 'Inline Spec', value: 'spec', description: 'Questions you write right here' },
			{ name: 'Labeler', value: 'labeler', description: 'A labeler you built in batchclassify' },
		],
	},
	labelerLocator({ show: { ...create, labelingWith: ['labeler'] } }),
	specField({ show: { ...create, labelingWith: ['spec'] } }),
	{
		displayName: 'Rows From',
		name: 'rowsFrom',
		type: 'options',
		default: 'items',
		displayOptions: { show: create },
		options: [
			{
				name: 'File URL',
				value: 'url',
				description: 'An https link to a CSV, TSV, JSONL or JSON file; one batch per input item',
			},
			{
				name: 'Input Items',
				value: 'items',
				description: 'Every input item becomes a row of one batch',
			},
		],
	},
	{
		displayName: 'File URL',
		name: 'sourceUrl',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. https://example.com/reviews.csv',
		displayOptions: { show: { ...create, rowsFrom: ['url'] } },
	},
	{
		displayName: 'File Format',
		name: 'sourceFormat',
		type: 'options',
		default: 'auto',
		displayOptions: { show: { ...create, rowsFrom: ['url'] } },
		options: [
			{ name: 'Auto-Detect', value: 'auto' },
			{ name: 'CSV', value: 'csv' },
			{ name: 'JSON', value: 'json' },
			{ name: 'JSONL', value: 'jsonl' },
			{ name: 'TSV', value: 'tsv' },
		],
	},
	...rowDataFields({ show: { ...create, rowsFrom: ['items'] } }),
	{
		displayName: 'Options',
		name: 'batchOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: create },
		options: [
			{
				displayName: 'Name',
				name: 'name',
				type: 'string',
				default: '',
				description: 'Shown in the runs list in batchclassify',
			},
			{
				displayName: 'Notify by Email',
				name: 'notifyEmail',
				type: 'boolean',
				default: false,
				description: 'Whether to email you when the batch is done',
			},
		],
	},
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: { show: getAll },
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		default: 50,
		typeOptions: { minValue: 1 },
		description: 'Max number of results to return',
		displayOptions: { show: { ...getAll, returnAll: [false] } },
	},
];

const BATCH_TIMEOUT_MS = 120000;

export async function executeBatch(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
	const operation = this.getNodeParameter('operation', 0) as string;

	if (operation === 'create' && this.getNodeParameter('rowsFrom', 0) === 'items') {
		return await createFromItems.call(this);
	}

	return await perItem.call(this, async (itemIndex) => {
		if (operation === 'create') return await createFromUrl.call(this, itemIndex);
		if (operation === 'getAll') return await getManyBatches.call(this, itemIndex);

		const batchId = String(this.getNodeParameter('batchId', itemIndex)).trim();
		if (batchId === '')
			throw new NodeOperationError(this.getNode(), 'Enter a batch ID', { itemIndex });
		const path = `/v1/batches/${encodeURIComponent(batchId)}`;
		const { body } =
			operation === 'cancel'
				? await apiRequest.call(this, { method: 'POST', path: `${path}/cancel`, itemIndex })
				: await apiRequest.call(this, { method: 'GET', path, itemIndex });
		return body;
	});
}

async function labelingTarget(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<{ body: IDataObject; fields: () => Promise<string[] | null> }> {
	if (this.getNodeParameter('labelingWith', itemIndex) === 'spec') {
		const spec = parseSpec(this.getNode(), this.getNodeParameter('spec', itemIndex), itemIndex);
		return { body: { spec }, fields: async () => specFields(spec) };
	}
	const labelerId = getLabelerId(this, itemIndex);
	const lookup = createLabelerLookup(this);
	return {
		body: { labeler_id: labelerId },
		fields: async () => (await lookup(labelerId, itemIndex)).input_fields,
	};
}

function applyOptions(this: IExecuteFunctions, body: IDataObject, itemIndex: number): void {
	const options = this.getNodeParameter('batchOptions', itemIndex, {}) as {
		name?: string;
		notifyEmail?: boolean;
	};
	if (options.name) body.name = options.name;
	if (options.notifyEmail !== undefined) body.notify_email = options.notifyEmail;
}

async function submitBatch(
	this: IExecuteFunctions,
	body: IDataObject,
	itemIndex: number,
): Promise<IDataObject> {
	const serialized = JSON.stringify(body);
	if (Buffer.byteLength(serialized, 'utf8') > MAX_BATCH_BODY_BYTES) {
		throw new NodeOperationError(
			this.getNode(),
			'These rows are over the 10 MiB limit for one batch',
			{
				itemIndex,
				description:
					'Split the items into smaller batches, or upload a file and use Rows From: File URL',
			},
		);
	}
	const scope = this.getExecutionId() || randomUUID();
	const { body: batch } = await apiRequest.call(this, {
		method: 'POST',
		path: '/v1/batches',
		body,
		idempotencyKey: idempotencyKey(scope, [
			this.getNode().id,
			'batch',
			String(itemIndex),
			serialized,
		]),
		timeoutMs: BATCH_TIMEOUT_MS,
		itemIndex,
	});
	return batch;
}

async function createFromItems(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
	const items = this.getInputData();
	const node = this.getNode();
	const pairedItem = items.map((_, item) => ({ item }));
	try {
		if (items.length > MAX_BATCH_ROWS) {
			throw new NodeOperationError(node, `A batch holds up to ${MAX_BATCH_ROWS} rows`, {
				description: 'Split the items, or upload a file and use Rows From: File URL',
			});
		}
		const { body, fields } = await labelingTarget.call(this, 0);
		const readsFields = this.getNodeParameter('rowData', 0) === 'autoMap' ? await fields() : null;
		body.rows = items.map((_, itemIndex) => readRow(this, itemIndex, readsFields));
		applyOptions.call(this, body, 0);
		return [[{ json: await submitBatch.call(this, body, 0), pairedItem }]];
	} catch (error) {
		if (this.continueOnFail()) {
			return [[{ json: { error: (error as Error).message }, pairedItem }]];
		}
		throw toNodeError(node, error);
	}
}

async function createFromUrl(this: IExecuteFunctions, itemIndex: number): Promise<IDataObject> {
	const { body } = await labelingTarget.call(this, itemIndex);
	const sourceUrl = String(this.getNodeParameter('sourceUrl', itemIndex)).trim();
	if (!/^https:\/\//i.test(sourceUrl)) {
		throw new NodeOperationError(this.getNode(), 'The file URL must start with https://', {
			itemIndex,
		});
	}
	body.source_url = sourceUrl;
	const format = this.getNodeParameter('sourceFormat', itemIndex) as string;
	if (format !== 'auto') body.source_format = format;
	applyOptions.call(this, body, itemIndex);
	return await submitBatch.call(this, body, itemIndex);
}

async function getManyBatches(this: IExecuteFunctions, itemIndex: number): Promise<IDataObject[]> {
	const returnAll = this.getNodeParameter('returnAll', itemIndex) as boolean;
	const limit = returnAll ? Infinity : (this.getNodeParameter('limit', itemIndex) as number);
	const batches: IDataObject[] = [];
	let cursor: string | null = null;
	do {
		const { body }: { body: IDataObject } = await apiRequest.call(this, {
			method: 'GET',
			path: '/v1/batches',
			qs: cursor === null ? undefined : { cursor },
			itemIndex,
		});
		if (Array.isArray(body.batches)) batches.push(...(body.batches as IDataObject[]));
		cursor =
			typeof body.next_cursor === 'string' && body.next_cursor !== '' ? body.next_cursor : null;
	} while (cursor !== null && batches.length < limit);
	return batches.slice(0, limit);
}
