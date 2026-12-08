import type { IExecuteFunctions, INodeExecutionData, INodeProperties } from 'n8n-workflow';

import { perItem } from '../perItem';
import { apiRequest } from '../transport';

export const accountProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['account'] } },
		options: [
			{
				name: 'Get',
				value: 'get',
				action: 'Get the account',
				description: 'Get your credit balance, plan and API key usage',
			},
		],
		default: 'get',
	},
];

export async function executeAccount(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
	return await perItem.call(this, async (itemIndex) => {
		const { body } = await apiRequest.call(this, { method: 'GET', path: '/v1/me', itemIndex });
		return body;
	});
}
