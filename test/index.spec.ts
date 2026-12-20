import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

describe('worker', () => {
	it('only accepts POST', async () => {
		expect((await SELF.fetch('https://example.com')).status).toBe(405);
	});

	it('answers a CORS preflight', async () => {
		const response = await SELF.fetch('https://example.com', { method: 'OPTIONS' });
		expect(response.status).toBe(204);
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
	});
});
