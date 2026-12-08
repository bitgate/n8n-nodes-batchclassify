import type {
	IDataObject,
	IHookFunctions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { LOW_CONFIDENCE } from '../Batchclassify/constants';
import { apiRequest } from '../Batchclassify/transport';
import { verifySignature } from './signature';

interface WebhookState {
	webhookId?: string;
	webhookSecret?: string;
}

interface RemoteWebhook {
	id: string;
	url: string;
	events: string[];
	min_confidence: number;
	enabled: boolean;
}

function selectedEvents(context: IHookFunctions | IWebhookFunctions): string[] {
	const events = context.getNodeParameter('events', []) as string[];
	return [...new Set(events)].sort();
}

function minConfidence(context: IHookFunctions): number {
	return context.getNodeParameter('minConfidence', LOW_CONFIDENCE) as number;
}

async function removeWebhook(this: IHookFunctions, webhookId: string): Promise<void> {
	await apiRequest.call(this, {
		method: 'DELETE',
		path: `/v1/webhooks/${encodeURIComponent(webhookId)}`,
		acceptStatuses: [404],
	});
}

export class BatchclassifyTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'batchclassify Trigger',
		name: 'batchclassifyTrigger',
		icon: {
			light: 'file:../Batchclassify/batchclassify.svg',
			dark: 'file:../Batchclassify/batchclassify.dark.svg',
		},
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["events"].join(", ")}}',
		description:
			'Starts the workflow when a batchclassify batch finishes or a label comes back unsure',
		defaults: {
			name: 'batchclassify Trigger',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'batchclassifyApi',
				required: true,
			},
		],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: 'webhook',
			},
		],
		properties: [
			{
				displayName: 'Events',
				name: 'events',
				type: 'multiOptions',
				required: true,
				default: ['batch.completed'],
				options: [
					{
						name: 'Batch Completed',
						value: 'batch.completed',
						description: 'A batch finished labeling; results are ready to download',
					},
					{
						name: 'Batch Failed',
						value: 'batch.failed',
						description: 'A batch stopped with an error',
					},
					{
						name: 'Low Confidence Label',
						value: 'label.low_confidence',
						description: 'An API label came back under your confidence threshold',
					},
				],
			},
			{
				displayName: 'Min Confidence',
				name: 'minConfidence',
				type: 'number',
				default: LOW_CONFIDENCE,
				typeOptions: { minValue: 0, maxValue: 1, numberPrecision: 2 },
				description: 'Labels whose lowest confidence is under this value fire the event',
				displayOptions: { show: { events: ['label.low_confidence'] } },
			},
		],
	};

	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const state = this.getWorkflowStaticData('node') as WebhookState;
				if (!state.webhookId) return false;

				const url = this.getNodeWebhookUrl('default') as string;
				const events = selectedEvents(this);
				const { body } = await apiRequest.call(this, { method: 'GET', path: '/v1/webhooks' });
				const hooks = Array.isArray(body.webhooks)
					? (body.webhooks as unknown as RemoteWebhook[])
					: [];
				const hook = hooks.find((candidate) => candidate.id === state.webhookId);

				const matches =
					hook !== undefined &&
					state.webhookSecret !== undefined &&
					hook.enabled &&
					hook.url === url &&
					[...hook.events].sort().join(',') === events.join(',') &&
					(!events.includes('label.low_confidence') || hook.min_confidence === minConfidence(this));
				if (matches) return true;

				// A stale hook on this same URL would keep firing with a secret we no longer hold
				if (hook !== undefined && hook.url === url) await removeWebhook.call(this, hook.id);
				delete state.webhookId;
				delete state.webhookSecret;
				return false;
			},

			async create(this: IHookFunctions): Promise<boolean> {
				const state = this.getWorkflowStaticData('node') as WebhookState;
				const url = this.getNodeWebhookUrl('default') as string;
				const events = selectedEvents(this);
				const body: IDataObject = {
					url,
					events,
					description: `n8n: ${this.getWorkflow().name ?? 'workflow'}`.slice(0, 200),
				};
				if (events.includes('label.low_confidence')) body.min_confidence = minConfidence(this);

				let created: IDataObject;
				try {
					({ body: created } = await apiRequest.call(this, {
						method: 'POST',
						path: '/v1/webhooks',
						body,
						unsafe: true,
					}));
				} catch (error) {
					const isUrlProblem =
						error instanceof NodeApiError &&
						error.httpCode === '400' &&
						/^url\b/i.test(error.message);
					throw isUrlProblem
						? new NodeOperationError(
								this.getNode(),
								'batchclassify can only send events to a public https URL',
								{
									description: `n8n gave this webhook URL: ${url}. Set WEBHOOK_URL to your public n8n address, or use a tunnel while testing.`,
								},
							)
						: new NodeApiError(this.getNode(), error as never);
				}

				if (typeof created.id !== 'string' || typeof created.secret !== 'string') {
					throw new NodeOperationError(
						this.getNode(),
						'batchclassify did not return a webhook ID and secret',
					);
				}
				state.webhookId = created.id;
				state.webhookSecret = created.secret;
				return true;
			},

			async delete(this: IHookFunctions): Promise<boolean> {
				const state = this.getWorkflowStaticData('node') as WebhookState;
				if (state.webhookId) {
					try {
						await removeWebhook.call(this, state.webhookId);
					} catch (error) {
						this.logger.warn('batchclassify: could not delete the webhook', {
							webhookId: state.webhookId,
							error: (error as Error).message,
						});
						return false;
					}
				}
				delete state.webhookId;
				delete state.webhookSecret;
				return true;
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const state = this.getWorkflowStaticData('node') as WebhookState;
		const request = this.getRequestObject();
		const rawBody = request.rawBody
			? request.rawBody.toString('utf8')
			: JSON.stringify(this.getBodyData());
		const header = this.getHeaderData()['batchclassify-signature'];
		const signature = Array.isArray(header) ? header.join(',') : (header ?? '');

		const nowSeconds = Math.floor(Date.now() / 1000);
		if (
			!state.webhookSecret ||
			!verifySignature(state.webhookSecret, rawBody, signature, nowSeconds)
		) {
			this.getResponseObject().status(401).json({ error: 'invalid_signature' });
			return { noWebhookResponse: true };
		}

		const event = this.getBodyData();
		const type = typeof event.type === 'string' ? event.type : '';
		const data = (
			typeof event.data === 'object' && event.data !== null ? event.data : {}
		) as IDataObject;

		// Test sends from the app only run the workflow while the editor is listening
		const isTest = type === 'webhook.test';
		const effectiveType = isTest ? String(data.sample_of ?? '') : type;
		const wanted =
			selectedEvents(this).includes(effectiveType) && (!isTest || this.getMode() === 'manual');
		if (!wanted) return { webhookResponse: { received: true } };

		return {
			workflowData: [
				this.helpers.returnJsonArray({
					event: type,
					event_id: event.id,
					event_created: event.created,
					...data,
				}),
			],
		};
	}
}
