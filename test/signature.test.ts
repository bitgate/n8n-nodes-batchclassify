import { createHmac } from 'crypto';
import { describe, expect, it } from 'vitest';

import {
	parseSignatureHeader,
	signPayload,
	verifySignature,
} from '../nodes/BatchclassifyTrigger/signature';

const secret = 'whsec_example0000000000000000000000000';
const otherSecret = 'whsec_dummy00000000000000000000000000';
const body = '{"id":"7b1e","type":"batch.completed","created":1765188000,"data":{"batch_id":"b1"}}';
const now = 1765188000;

function header(timestamp: number, ...secrets: string[]): string {
	return [
		`t=${timestamp}`,
		...secrets.map((key) => `v1=${signPayload(key, String(timestamp), body)}`),
	].join(',');
}

describe('signPayload', () => {
	it('is HMAC-SHA256 hex over "<t>.<raw body>" keyed with the whole whsec_ secret', () => {
		const expected = createHmac('sha256', secret).update(`${now}.${body}`).digest('hex');
		expect(signPayload(secret, String(now), body)).toBe(expected);
	});
});

describe('verifySignature', () => {
	it('accepts a fresh, correctly signed body', () => {
		expect(verifySignature(secret, body, header(now, secret), now)).toBe(true);
	});

	it('accepts any matching v1 while the secret rotates', () => {
		expect(verifySignature(secret, body, header(now, otherSecret, secret), now)).toBe(true);
		expect(verifySignature(secret, body, header(now, secret, otherSecret), now)).toBe(true);
	});

	it('accepts small clock skew in both directions', () => {
		expect(verifySignature(secret, body, header(now - 299, secret), now)).toBe(true);
		expect(verifySignature(secret, body, header(now + 299, secret), now)).toBe(true);
	});

	it('rejects a tampered body', () => {
		const tampered = body.replace('batch.completed', 'batch.failed');
		expect(verifySignature(secret, tampered, header(now, secret), now)).toBe(false);
	});

	it('rejects a signature made with another secret', () => {
		expect(verifySignature(secret, body, header(now, otherSecret), now)).toBe(false);
	});

	it('rejects a re-signed timestamp', () => {
		const signature = signPayload(secret, String(now - 1000), body);
		expect(verifySignature(secret, body, `t=${now},v1=${signature}`, now)).toBe(false);
	});

	it('rejects old and future timestamps outside 5 minutes', () => {
		expect(verifySignature(secret, body, header(now - 301, secret), now)).toBe(false);
		expect(verifySignature(secret, body, header(now + 301, secret), now)).toBe(false);
	});

	it('rejects malformed headers', () => {
		const signature = signPayload(secret, String(now), body);
		for (const value of [
			'',
			`v1=${signature}`,
			`t=${now}`,
			`t=abc,v1=${signature}`,
			`t=${now},v1=${signature.toUpperCase()}`,
			`t=${now},v1=${signature.slice(1)}`,
			`t=${now},v0=${signature}`,
		]) {
			expect(verifySignature(secret, body, value, now)).toBe(false);
		}
	});
});

describe('parseSignatureHeader', () => {
	it('reads the timestamp and every v1 value, ignoring unknown parts and spaces', () => {
		const a = 'a'.repeat(64);
		const b = 'b'.repeat(64);
		expect(parseSignatureHeader(`t=123, v1=${a}, v2=zzz, v1=${b}`)).toEqual({
			timestamp: '123',
			signatures: [a, b],
		});
	});
});
