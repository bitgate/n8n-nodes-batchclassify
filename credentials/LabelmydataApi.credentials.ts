import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

import { LABELMYDATA_BASE_URL } from '../nodes/Labelmydata/constants';

export class LabelmydataApi implements ICredentialType {
	name = 'labelmydataApi';

	displayName = 'Labelmydata API';

	icon: Icon = {
		light: 'file:../nodes/Labelmydata/labelmydata.svg',
		dark: 'file:../nodes/Labelmydata/labelmydata.dark.svg',
	};

	documentationUrl = 'https://github.com/bitgate/n8n-nodes-labelmydata#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			placeholder: 'lmd_live_...',
			description: 'Create a key on the API page in labelmydata',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: LABELMYDATA_BASE_URL,
			description: 'Leave as is unless labelmydata support tells you otherwise',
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
