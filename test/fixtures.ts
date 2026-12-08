import type { IDataObject } from 'n8n-workflow';

export const LABELER_ID = '6f1c2b8e-4c1a-4a52-9a53-0c1f3e2d7b10';
export const IMAGE_LABELER_ID = '0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d';
export const BATCH_ID = '2d7e8a4c-1b3f-4e6a-9c5d-7f8e9a0b1c2d';

export function labeler(overrides: IDataObject = {}): IDataObject {
	return {
		id: LABELER_ID,
		name: 'Ticket triage',
		description: '',
		kind: 'table',
		category_tag: null,
		template_id: null,
		input_fields: ['message'],
		output_fields: [
			{ name: 'is_urgent', question_type: 'noul', type: 'boolean', description: '' },
			{
				name: 'topic',
				question_type: 'choice',
				type: 'string',
				description: '',
				enum: ['Billing', 'Bug'],
			},
		],
		spec: { title: 'Ticket triage', questions: [] },
		created_at: '2026-12-01T10:00:00.000Z',
		updated_at: '2026-12-01T10:00:00.000Z',
		...overrides,
	};
}

export function okResult(index: number, minConfidence = 0.9): IDataObject {
	return {
		index,
		status: 'ok',
		labels: { is_urgent: index % 2 === 0, topic: 'Billing' },
		confidence: { is_urgent: minConfidence, topic: 0.99 },
		min_confidence: minConfidence,
		low_confidence: minConfidence < 0.75,
		credits: 1,
		error: null,
	};
}

export function failedResult(index: number, error: string): IDataObject {
	return {
		index,
		status: 'failed',
		labels: {},
		confidence: {},
		min_confidence: null,
		low_confidence: false,
		credits: 0,
		error,
	};
}

export function labelResponse(
	results: IDataObject[],
	labelerId: string | null = LABELER_ID,
): IDataObject {
	return {
		request_id: '9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f',
		labeler_id: labelerId,
		results,
		credits_used: results.reduce((sum, result) => sum + Number(result.credits), 0),
		balance: 4210,
	};
}

export function batch(overrides: IDataObject = {}): IDataObject {
	return {
		id: BATCH_ID,
		status: 'queued',
		name: 'From n8n',
		labeler_id: LABELER_ID,
		rows_total: 3,
		rows_done: 0,
		rows_ok: 0,
		rows_failed: 0,
		progress: 0,
		credits_charged: 3,
		credits_refunded: 0,
		error: null,
		created_at: '2026-12-08T10:00:00.000Z',
		started_at: null,
		finished_at: null,
		summary: null,
		results: null,
		...overrides,
	};
}
