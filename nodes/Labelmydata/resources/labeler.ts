import type { IExecuteFunctions, INodeExecutionData, INodeProperties } from 'n8n-workflow';

import { labelerLocator } from '../fields';
import { perItem } from '../perItem';
import { getLabelerId } from '../rows';
import { apiRequest } from '../transport';

const show = { resource: ['labeler'] };

export const labelerProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show },
		options: [
			{
				name: 'Get',
				value: 'get',
				action: 'Get a labeler',
				description: 'Get a labeler with its questions and output fields',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				action: 'Get many labelers',
				description: 'List your labelers',
			},
		],
		default: 'get',
	},
	labelerLocator({ show: { ...show, operation: ['get'] } }),
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: { show: { ...show, operation: ['getAll'] } },
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		default: 50,
		typeOptions: { minValue: 1 },
		description: 'Max number of results to return',
		displayOptions: { show: { ...show, operation: ['getAll'], returnAll: [false] } },
	},
];

export async function executeLabeler(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
	const operation = this.getNodeParameter('operation', 0) as string;

	return await perItem.call(this, async (itemIndex) => {
		if (operation === 'get') {
			const labelerId = getLabelerId(this, itemIndex);
			const { body } = await apiRequest.call(this, {
				method: 'GET',
				path: `/v1/labelers/${encodeURIComponent(labelerId)}`,
				itemIndex,
			});
			return body;
		}

		const { body } = await apiRequest.call(this, {
			method: 'GET',
			path: '/v1/labelers',
			itemIndex,
		});
		const labelers = Array.isArray(body.labelers) ? body.labelers : [];
		const returnAll = this.getNodeParameter('returnAll', itemIndex) as boolean;
		return returnAll
			? labelers
			: labelers.slice(0, this.getNodeParameter('limit', itemIndex) as number);
	});
}
