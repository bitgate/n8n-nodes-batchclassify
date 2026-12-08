import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

import { BATCHCLASSIFY_BASE_URL } from '../nodes/Batchclassify/constants';

export class BatchclassifyApi implements ICredentialType {
	name = 'batchclassifyApi';

	displayName = 'Batchclassify API';

	icon: Icon = {
		light: 'file:../nodes/Batchclassify/batchclassify.svg',
		dark: 'file:../nodes/Batchclassify/batchclassify.dark.svg',
	};

	documentationUrl = 'https://github.com/bitgate/n8n-nodes-batchclassify#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			placeholder: 'bc_live_...',
			description: 'Create a key on the API page in batchclassify',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: BATCHCLASSIFY_BASE_URL,
			description: 'Leave as is unless batchclassify support tells you otherwise',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl}}',
			url: '/v1/me',
		},
	};
}
