export const LABELMYDATA_BASE_URL = 'https://labelmydata.bitgate.dev';

export const LOW_CONFIDENCE = 0.75;
export const MAX_ITEMS_PER_REQUEST = 25;
export const MAX_IMAGE_BASE64_CHARS = 16 * 1024 * 1024;
export const MAX_BATCH_ROWS = 100000;
export const MAX_BATCH_BODY_BYTES = 10 * 1024 * 1024;

export const WEBHOOK_EVENTS = ['batch.completed', 'batch.failed', 'label.low_confidence'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
