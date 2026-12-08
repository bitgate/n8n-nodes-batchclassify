import type {
	IBinaryData,
	IDataObject,
	IExecuteFunctions,
	IHookFunctions,
	IHttpRequestOptions,
	INode,
	INodeExecutionData,
	IWebhookFunctions,
} from 'n8n-workflow';
import { vi } from 'vitest';

export const BASE_URL = 'https://api.example.test';
export const API_KEY = 'bc_live_example_dummy_key';

export interface RecordedRequest {
	method: string;
	url: string;
	path: string;
	qs?: IDataObject;
	body?: IDataObject;
	headers: IDataObject;
	timeout?: number;
}

export interface MockResponse {
	statusCode: number;
	body?: unknown;
	headers?: IDataObject;
}

export type Handler = (request: RecordedRequest, index: number) => MockResponse | Error;

export function mockHttp(handler: Handler) {
	const requests: RecordedRequest[] = [];
	const fn = vi.fn(async (credentialType: string, options: IHttpRequestOptions) => {
		if (credentialType !== 'batchclassifyApi')
			throw new Error(`unexpected credential ${credentialType}`);
		const url = String(options.url);
		const request: RecordedRequest = {
			method: String(options.method),
			url,
			path: url.startsWith(BASE_URL) ? url.slice(BASE_URL.length) : url,
			qs: options.qs as IDataObject | undefined,
			body: options.body as IDataObject | undefined,
			headers: (options.headers ?? {}) as IDataObject,
			timeout: options.timeout,
		};
		requests.push(request);
		const response = handler(request, requests.length - 1);
		if (response instanceof Error) throw response;
		return {
			statusCode: response.statusCode,
			body: response.body ?? {},
			headers: { 'x-request-id': `req_${requests.length}`, ...(response.headers ?? {}) },
		};
	});
	return { fn, requests };
}

export function networkError(code: string): Error {
	return Object.assign(new Error(`connect ${code}`), { code });
}

export type ParamValue = unknown | ((itemIndex: number) => unknown);

export interface ContextOptions {
	params: Record<string, ParamValue>;
	items?: INodeExecutionData[];
	http: ReturnType<typeof mockHttp>;
	continueOnFail?: boolean;
	executionId?: string;
	binary?: Record<string, { data: Buffer; mimeType: string }>;
	baseUrl?: string;
}

export const NODE: INode = {
	id: 'node-0001',
	name: 'batchclassify',
	type: 'n8n-nodes-batchclassify.batchclassify',
	typeVersion: 1,
	position: [0, 0],
	parameters: {},
};

function readParam(
	params: Record<string, ParamValue>,
	name: string,
	itemIndex: number,
	fallback: unknown,
	extractValue: boolean,
): unknown {
	const [head, ...rest] = name.split('.');
	let value: unknown = params[head];
	if (typeof value === 'function') value = (value as (index: number) => unknown)(itemIndex);
	for (const key of rest) {
		value = value !== null && typeof value === 'object' ? (value as IDataObject)[key] : undefined;
	}
	if (value === undefined) return fallback;
	if (extractValue && value !== null && typeof value === 'object' && '__rl' in value) {
		return (value as unknown as { value: unknown }).value;
	}
	return value;
}

export function executeContext(options: ContextOptions): IExecuteFunctions {
	const items: INodeExecutionData[] = options.items ?? [{ json: {} }];
	const credentials = { apiKey: API_KEY, baseUrl: options.baseUrl ?? BASE_URL };

	const context = {
		getInputData: () => items,
		getNode: () => NODE,
		getExecutionId: () => options.executionId ?? 'exec-1',
		continueOnFail: () => options.continueOnFail ?? false,
		getCredentials: async () => credentials,
		getNodeParameter: (
			name: string,
			itemIndex: number,
			fallback?: unknown,
			parameterOptions?: { extractValue?: boolean },
		) =>
			readParam(options.params, name, itemIndex, fallback, parameterOptions?.extractValue === true),
		helpers: {
			httpRequestWithAuthentication: options.http.fn,
			assertBinaryData: (itemIndex: number, property: string): IBinaryData => {
				const binary = items[itemIndex].binary?.[property];
				if (!binary) throw new Error(`No binary field "${property}" on item ${itemIndex}`);
				return binary;
			},
			getBinaryDataBuffer: async (itemIndex: number, property: string) =>
				Buffer.from(items[itemIndex].binary?.[property]?.data ?? '', 'base64'),
			returnJsonArray: (data: IDataObject | IDataObject[]) =>
				(Array.isArray(data) ? data : [data]).map((json) => ({ json })),
		},
	};
	return context as unknown as IExecuteFunctions;
}

export interface HookOptions {
	params: Record<string, unknown>;
	http: ReturnType<typeof mockHttp>;
	staticData?: IDataObject;
	webhookUrl?: string;
	workflowName?: string;
}

export function hookContext(options: HookOptions) {
	const staticData = options.staticData ?? {};
	const warn = vi.fn();
	const context = {
		getNode: () => ({
			...NODE,
			name: 'batchclassify Trigger',
			type: 'n8n-nodes-batchclassify.batchclassifyTrigger',
		}),
		getCredentials: async () => ({ apiKey: API_KEY, baseUrl: BASE_URL }),
		getNodeParameter: (name: string, fallback?: unknown) => options.params[name] ?? fallback,
		getWorkflowStaticData: () => staticData,
		getNodeWebhookUrl: () => options.webhookUrl ?? 'https://n8n.example.com/webhook/abc/webhook',
		getWorkflow: () => ({ id: 'wf1', name: options.workflowName ?? 'Ticket triage', active: true }),
		logger: { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() },
		helpers: { httpRequestWithAuthentication: options.http.fn },
	};
	return { context: context as unknown as IHookFunctions, staticData, warn };
}

export interface WebhookOptions {
	params: Record<string, unknown>;
	staticData: IDataObject;
	rawBody: string;
	headers: Record<string, string>;
	mode?: 'manual' | 'trigger';
}

export function webhookContext(options: WebhookOptions) {
	const response = { status: vi.fn(), json: vi.fn() };
	response.status.mockReturnValue(response);
	const context = {
		getNode: () => NODE,
		getNodeParameter: (name: string, fallback?: unknown) => options.params[name] ?? fallback,
		getWorkflowStaticData: () => options.staticData,
		getRequestObject: () => ({ rawBody: Buffer.from(options.rawBody, 'utf8') }),
		getResponseObject: () => response,
		getHeaderData: () => options.headers,
		getBodyData: () => JSON.parse(options.rawBody) as IDataObject,
		getMode: () => options.mode ?? 'trigger',
		helpers: {
			returnJsonArray: (data: IDataObject | IDataObject[]) =>
				(Array.isArray(data) ? data : [data]).map((json) => ({ json })),
		},
	};
	return { context: context as unknown as IWebhookFunctions, response };
}
