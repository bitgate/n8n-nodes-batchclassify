import type { IDisplayOptions, INodeProperties } from 'n8n-workflow';

const UUID_PATTERN =
	'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

export const EXAMPLE_SPEC = JSON.stringify(
	{
		title: 'Support ticket triage',
		questions: [
			{
				id: 'is_urgent',
				type: 'noul',
				instructions: 'Does the customer need help right away?',
				criteria: { true: 'They are blocked or losing money', false: 'It can wait' },
			},
			{
				id: 'topic',
				type: 'choice',
				instructions: 'What is the ticket about?',
				criteria: {
					Billing: 'Payments, invoices or refunds',
					Bug: 'Something is broken',
					Other: 'Anything else',
				},
			},
		],
	},
	null,
	2,
);

const EXAMPLE_ROW = JSON.stringify(
	{ review: 'Arrived two weeks late and the box was crushed' },
	null,
	2,
);

function withShow(
	displayOptions: IDisplayOptions,
	extra: Record<string, string[]>,
): IDisplayOptions {
	return { ...displayOptions, show: { ...displayOptions.show, ...extra } };
}

export function labelerLocator(displayOptions: IDisplayOptions): INodeProperties {
	return {
		displayName: 'Labeler',
		name: 'labeler',
		type: 'resourceLocator',
		default: { mode: 'list', value: '' },
		required: true,
		description: 'A labeler you built in batchclassify',
		displayOptions,
		modes: [
			{
				displayName: 'From List',
				name: 'list',
				type: 'list',
				typeOptions: { searchListMethod: 'searchLabelers', searchable: true },
			},
			{
				displayName: 'By ID',
				name: 'id',
				type: 'string',
				placeholder: 'e.g. 6f1c2b8e-4c1a-4a52-9a53-0c1f3e2d7b10',
				validation: [
					{
						type: 'regex',
						properties: { regex: UUID_PATTERN, errorMessage: 'Not a valid labeler ID' },
					},
				],
			},
		],
	};
}

export function specField(displayOptions: IDisplayOptions): INodeProperties {
	return {
		displayName: 'Spec',
		name: 'spec',
		type: 'json',
		required: true,
		default: EXAMPLE_SPEC,
		description:
			'A title and 1 to 8 questions. Types: noul (yes/no), choice, score and box (images).',
		displayOptions,
	};
}

export function rowDataFields(displayOptions: IDisplayOptions): INodeProperties[] {
	return [
		{
			displayName: 'Row Data',
			name: 'rowData',
			type: 'options',
			default: 'autoMap',
			displayOptions,
			options: [
				{
					name: 'Auto-Map Input Data',
					value: 'autoMap',
					description:
						'Send the fields the labeler reads, or the whole item if it reads every field',
				},
				{
					name: 'Define Below',
					value: 'defineBelow',
					description: 'Choose the fields to send',
				},
				{
					name: 'Using JSON',
					value: 'json',
					description: 'Send a JSON object as the row',
				},
			],
		},
		{
			displayName: 'Fields',
			name: 'fields',
			type: 'fixedCollection',
			typeOptions: { multipleValues: true },
			default: {},
			placeholder: 'Add Field',
			displayOptions: withShow(displayOptions, { rowData: ['defineBelow'] }),
			options: [
				{
					displayName: 'Field',
					name: 'values',
					values: [
						{
							displayName: 'Name',
							name: 'name',
							type: 'string',
							default: '',
							placeholder: 'e.g. review',
						},
						{
							displayName: 'Value',
							name: 'value',
							type: 'string',
							default: '',
						},
					],
				},
			],
		},
		{
			displayName: 'Row JSON',
			name: 'jsonRow',
			type: 'json',
			required: true,
			default: EXAMPLE_ROW,
			displayOptions: withShow(displayOptions, { rowData: ['json'] }),
		},
	];
}
