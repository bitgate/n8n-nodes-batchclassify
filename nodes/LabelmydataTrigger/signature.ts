import { createHmac } from 'crypto';

export const SIGNATURE_TOLERANCE_SECONDS = 300;

interface ParsedSignature {
	timestamp: string;
	signatures: string[];
}

export function parseSignatureHeader(header: string): ParsedSignature | null {
	let timestamp: string | null = null;
	const signatures: string[] = [];

	for (const part of header.split(',')) {
		const separator = part.indexOf('=');
		if (separator === -1) continue;
		const key = part.slice(0, separator).trim();
		const value = part.slice(separator + 1).trim();
		if (key === 't' && /^\d{1,12}$/.test(value)) timestamp = value;
		else if (key === 'v1' && /^[0-9a-f]{64}$/.test(value)) signatures.push(value);
	}

	return timestamp === null || signatures.length === 0 ? null : { timestamp, signatures };
}

export function signPayload(secret: string, timestamp: string, rawBody: string): string {
	return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex');
}

export function verifySignature(
	secret: string,
	rawBody: string,
	header: string,
	nowSeconds: number,
): boolean {
	const parsed = parseSignatureHeader(header);
	if (parsed === null) return false;
	if (Math.abs(nowSeconds - Number(parsed.timestamp)) > SIGNATURE_TOLERANCE_SECONDS) return false;

	const expected = signPayload(secret, parsed.timestamp, rawBody);
	return parsed.signatures.some((candidate) => constantTimeEqual(candidate, expected));
}

function constantTimeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let difference = 0;
	for (let index = 0; index < a.length; index++) {
		difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
	}
	return difference === 0;
}
