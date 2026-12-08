import type {
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodeListSearchResult,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';

import { accountProperties, executeAccount } from './resources/account';
import { batchProperties, executeBatch } from './resources/batch';
import { executeLabel, labelProperties } from './resources/label';
import { executeLabeler, labelerProperties } from './resources/labeler';
import type { Labeler } from './rows';
import { apiRequest } from './transport';

export class Labelmydata implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'labelmydata',
		name: 'labelmydata',
		icon: { light: 'file:labelmydata.svg', dark: 'file:labelmydata.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Label rows and images with your labelmydata labelers and route them by confidence',
		defaults: {
			name: 'labelmydata',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'labelmydataApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Account', value: 'account' },
					{ name: 'Batch', value: 'batch' },
					{ name: 'Label', value: 'label' },
					{ name: 'Labeler', value: 'labeler' },
				],
				default: 'label',
			},
			...labelProperties,
			...batchProperties,
			...labelerProperties,
			...accountProperties,
		],
	};

	methods = {
		listSearch: {
			async searchLabelers(
				this: ILoadOptionsFunctions,
				filter?: string,
			): Promise<INodeListSearchResult> {
				const { body } = await apiRequest.call(this, { method: 'GET', path: '/v1/labelers' });
				const labelers = Array.isArray(body.labelers)
					? (body.labelers as unknown as Labeler[])
					: [];
				const needle = (filter ?? '').trim().toLowerCase();
				return {
					results: labelers
						.filter(
							(labeler) =>
								needle === '' ||
								labeler.name.toLowerCase().includes(needle) ||
								labeler.id.toLowerCase() === needle,
						)
						.map((labeler) => ({
							name: labeler.kind === 'images' ? `${labeler.name} (images)` : labeler.name,
							value: labeler.id,
						})),
				};
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const resource = this.getNodeParameter('resource', 0) as string;
		if (resource === 'label') return await executeLabel.call(this);
		if (resource === 'batch') return await executeBatch.call(this);
		if (resource === 'labeler') return await executeLabeler.call(this);
		return await executeAccount.call(this);
	}
}
