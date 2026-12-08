import type { IDataObject, IExecuteFunctions, INode } from 'n8n-workflow';
import { jsonParse, NodeOperationError } from 'n8n-workflow';

import { apiRequest } from './transport';

export interface Labeler {
	id: string;
	name: string;
	kind: 'table' | 'images';
	input_fields: string[] | null;
	output_fields: Array<{ name: string; question_type: string; type: string }>;
}

export type LabelerLookup = (labelerId: string, itemIndex: number) => Promise<Labeler>;

export function isObject(value: unknown): value is IDataObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createLabelerLookup(context: IExecuteFunctions): LabelerLookup {
	const cache = new Map<string, Promise<Labeler>>();
	return async (labelerId, itemIndex) => {
		let pending = cache.get(labelerId);
		if (pending === undefined) {
			pending = apiRequest
				.call(context, {
					method: 'GET',
					path: `/v1/labelers/${encodeURIComponent(labelerId)}`,
					itemIndex,
				})
				.then((response) => response.body as unknown as Labeler);
			cache.set(labelerId, pending);
		}
		return await pending;
	};
}

export function getLabelerId(context: IExecuteFunctions, itemIndex: number): string {
	const value = context.getNodeParameter('labeler', itemIndex, '', { extractValue: true });
	const labelerId = typeof value === 'string' ? value.trim() : '';
	if (labelerId === '') {
		throw new NodeOperationError(context.getNode(), 'Choose a labeler', { itemIndex });
	}
	return labelerId;
}

export function parseSpec(node: INode, value: unknown, itemIndex: number): IDataObject {
	const spec =
		typeof value === 'string'
			? jsonParse<unknown>(value, { errorMessage: 'The spec is not valid JSON' })
			: value;
	if (!isObject(spec) || !Array.isArray(spec.questions) || spec.questions.length === 0) {
		throw new NodeOperationError(node, 'The spec needs a title and at least one question', {
			itemIndex,
			description: 'Start from the example in the Spec field',
		});
	}
	return spec;
}

export function specFields(spec: IDataObject): string[] | null {
	return Array.isArray(spec.fields) ? spec.fields.map(String) : null;
}

export function readRow(
	context: IExecuteFunctions,
	itemIndex: number,
	fields: string[] | null,
): IDataObject {
	const mode = context.getNodeParameter('rowData', itemIndex) as string;

	if (mode === 'defineBelow') {
		const values = context.getNodeParameter('fields.values', itemIndex, []) as Array<{
			name?: string;
			value?: unknown;
		}>;
		const row: IDataObject = {};
		for (const { name, value } of values) {
			if (name) row[name] = value as IDataObject[string];
		}
		return row;
	}

	if (mode === 'json') {
		const raw = context.getNodeParameter('jsonRow', itemIndex);
		const row =
			typeof raw === 'string'
				? jsonParse<unknown>(raw, { errorMessage: 'Row JSON is not valid JSON' })
				: raw;
		if (!isObject(row)) {
			throw new NodeOperationError(context.getNode(), 'Row JSON must be an object', { itemIndex });
		}
		return row;
	}

	// Auto-map sends only the fields the labeler reads, so big unrelated fields never count toward size limits
	const json = context.getInputData()[itemIndex].json;
	if (fields === null) return json;
	const row: IDataObject = {};
	for (const field of fields) {
		if (Object.prototype.hasOwnProperty.call(json, field)) row[field] = json[field];
	}
	return Object.keys(row).length > 0 ? row : json;
}
