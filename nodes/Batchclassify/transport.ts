import { createHash } from 'crypto';
import type {
	IDataObject,
	IExecuteFunctions,
	IHookFunctions,
	IHttpRequestMethods,
	ILoadOptionsFunctions,
	IN8nHttpFullResponse,
	INode,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';

import { BATCHCLASSIFY_BASE_URL } from './constants';

export type ApiContext = IExecuteFunctions | ILoadOptionsFunctions | IHookFunctions;

export interface ApiRequest {
	method: IHttpRequestMethods;
	path: string;
	body?: IDataObject;
	qs?: IDataObject;
	idempotencyKey?: string;
	timeoutMs?: number;
	itemIndex?: number;
	unsafe?: boolean;
	acceptStatuses?: number[];
}

export interface ApiResponse {
	statusCode: number;
	body: IDataObject;
	requestId: string | undefined;
}

const USER_AGENT = 'n8n-nodes-batchclassify';
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_ATTEMPTS = 5;
const MAX_WAIT_SECONDS = 60;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const NETWORK_ERROR = /^(E[A-Z_]+|ERR_[A-Z_]+)$/;

export async function getBaseUrl(this: ApiContext): Promise<string> {
	const credentials = await this.getCredentials('batchclassifyApi');
	const configured = typeof credentials.baseUrl === 'string' ? credentials.baseUrl.trim() : '';
	return (configured || BATCHCLASSIFY_BASE_URL).replace(/\/+$/, '');
}

export async function apiRequest(this: ApiContext, request: ApiRequest): Promise<ApiResponse> {
	const baseUrl = await getBaseUrl.call(this);
	const headers: IDataObject = { Accept: 'application/json', 'User-Agent': USER_AGENT };
	if (request.idempotencyKey !== undefined) headers['Idempotency-Key'] = request.idempotencyKey;

	for (let attempt = 1; ; attempt++) {
		const canRetry = attempt < MAX_ATTEMPTS;
		let response: IN8nHttpFullResponse;
		try {
			response = (await this.helpers.httpRequestWithAuthentication.call(this, 'batchclassifyApi', {
				method: request.method,
				url: `${baseUrl}${request.path}`,
				qs: request.qs,
				body: request.body,
				headers,
				json: true,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
				timeout: request.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			})) as IN8nHttpFullResponse;
		} catch (error) {
			// Connection-level failures are safe to repeat when the request is idempotent
			if (canRetry && !request.unsafe && isNetworkError(error)) {
				await sleep(backoffMs(attempt));
				continue;
			}
			throw new NodeApiError(this.getNode(), error as JsonObject, {
				message: 'Could not reach batchclassify',
				description: (error as Error).message,
				itemIndex: request.itemIndex,
			});
		}

		const statusCode = response.statusCode;
		const body = asObject(response.body);
		const requestId = headerValue(response.headers, 'x-request-id');
		if ((statusCode >= 200 && statusCode < 300) || request.acceptStatuses?.includes(statusCode)) {
			return { statusCode, body, requestId };
		}

		const code = typeof body.error === 'string' ? body.error : '';
		const neverRan = statusCode === 429 || code === 'idempotency_in_progress';
		const transient = neverRan || (!request.unsafe && RETRYABLE_STATUSES.has(statusCode));
		if (transient && canRetry) {
			await sleep(retryDelayMs(response.headers, attempt));
			continue;
		}
		throw apiError(this.getNode(), statusCode, body, requestId, request.itemIndex);
	}
}

export function apiError(
	node: INode,
	statusCode: number,
	body: IDataObject,
	requestId: string | undefined,
	itemIndex?: number,
): NodeApiError {
	const code = typeof body.error === 'string' ? body.error : `http_${statusCode}`;
	const message =
		typeof body.message === 'string' && body.message !== ''
			? body.message
			: `batchclassify answered with HTTP ${statusCode}`;
	const reference = requestId ? `code ${code}, request ${requestId}` : `code ${code}`;
	const hint = hintFor(code, body);

	return new NodeApiError(
		node,
		{ ...body, status: statusCode, request_id: requestId ?? null } as JsonObject,
		{
			message,
			description: hint ? `${hint} (${reference})` : `(${reference})`,
			httpCode: String(statusCode),
			itemIndex,
		},
	);
}

export function toNodeError(
	node: INode,
	error: unknown,
	itemIndex?: number,
): NodeApiError | NodeOperationError {
	if (error instanceof NodeApiError || error instanceof NodeOperationError) return error;
	return new NodeOperationError(node, error as Error, { itemIndex });
}

export function idempotencyKey(scope: string, parts: string[]): string {
	const safeScope = scope.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48) || 'run';
	const digest = createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 40);
	return `n8n:${safeScope}:${digest}`;
}

function hintFor(code: string, body: IDataObject): string | undefined {
	switch (code) {
		case 'unauthenticated':
		case 'invalid_api_key':
			return 'Check the API key in your batchclassify credential';
		case 'insufficient_credit':
			return typeof body.top_up_url === 'string'
				? `Top up your credits at ${body.top_up_url}`
				: 'Top up your batchclassify credits';
		case 'key_monthly_cap_reached':
			return "Raise this key's monthly credit cap in batchclassify, or use another key";
		case 'account_blocked':
			return 'Contact batchclassify support';
		case 'not_found':
			return 'Check the ID; it may have been deleted';
		case 'too_large':
			return 'Send fewer items per request, or use a file URL';
		case 'rate_limited':
			return 'This key is sending too many requests; try again shortly';
		case 'limit_reached':
			return 'Delete ones you no longer use in batchclassify, then try again';
		case 'upstream_failed':
			return 'Labeling is unavailable right now; try again in a minute';
		default:
			return undefined;
	}
}

// n8n wraps transport failures in a NodeApiError, so we look through the cause chain for the code
function isNetworkError(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth++) {
		const { code, cause, errorResponse } = current as {
			code?: unknown;
			cause?: unknown;
			errorResponse?: unknown;
		};
		if (typeof code === 'string' && NETWORK_ERROR.test(code)) return true;
		current = cause ?? errorResponse;
	}
	return false;
}

function backoffMs(attempt: number): number {
	return Math.min(1000 * 2 ** (attempt - 1), 8000);
}

function retryDelayMs(headers: IDataObject, attempt: number): number {
	const value = headerValue(headers, 'retry-after');
	if (value !== undefined) {
		const seconds = /^\d+$/.test(value) ? Number(value) : (Date.parse(value) - Date.now()) / 1000;
		if (Number.isFinite(seconds)) return Math.min(Math.max(seconds, 1), MAX_WAIT_SECONDS) * 1000;
	}
	return backoffMs(attempt);
}

function headerValue(headers: IDataObject | undefined, name: string): string | undefined {
	if (!headers) return undefined;
	const match = Object.keys(headers).find((key) => key.toLowerCase() === name);
	const value = match === undefined ? undefined : headers[match];
	if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : undefined;
	return value === undefined || value === null ? undefined : String(value);
}

function asObject(value: unknown): IDataObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as IDataObject)
		: {};
}
