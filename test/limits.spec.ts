import { env, fetchMock, runInDurableObject, SELF } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clientKey, DailyUsage, retryAfterSeconds } from '../src/limits';

const usage = (name: string) => (env as any).DAILY_USAGE.getByName(name) as DurableObjectStub<DailyUsage>;

const limits = (client: number, total: number, minute = 1000) => ({ minute, client, total });

describe('DailyUsage', () => {
	it('limits a client per minute exactly', async () => {
		const stub = usage('minute');
		const at = (time: string) => stub.take('a', limits(100, 100, 3), `2026-01-01T${time}Z`);
		const results = await Promise.all(Array.from({ length: 8 }, () => at('10:00:30')));
		expect(results.filter((r) => r === null).length).toBe(3);
		expect(results.filter((r) => r === 'burst').length).toBe(5);
		expect(await at('10:01:00')).toBeNull();
	});

	it('stops a client at its own limit without affecting others', async () => {
		const stub = usage('client');
		expect([await stub.take('a', limits(2, 100)), await stub.take('a', limits(2, 100)), await stub.take('a', limits(2, 100))]).toEqual([null, null, 'client']);
		expect(await stub.take('b', limits(2, 100))).toBeNull();
	});

	it('stops everyone at the total, also when requests arrive together', async () => {
		const stub = usage('total');
		const results = await Promise.all(Array.from({ length: 20 }, (_, i) => stub.take(`c${i}`, limits(5, 7))));
		expect(results.filter((r) => r === null).length).toBe(7);
		expect(results.filter((r) => r === 'total').length).toBe(13);
	});

	it('starts again the next day and forgets the previous one', async () => {
		const stub = usage('days');
		await stub.take('a', limits(1, 1), '2026-01-01T10:00:00Z');
		expect(await stub.take('a', limits(1, 1), '2026-01-01T10:00:00Z')).toBe('total');
		expect(await stub.take('a', limits(1, 1), '2026-01-02T10:00:00Z')).toBeNull();
		const days = await runInDurableObject(stub, (_: DailyUsage, state) =>
			state.storage.sql.exec('SELECT DISTINCT day FROM usage').toArray()
		);
		expect(days).toEqual([{ day: '2026-01-02' }]);
	});
});

describe('clientKey', () => {
	it('groups an IPv6 /64, separates IPv4, and hides the address', async () => {
		expect(await clientKey('2001:db8:1:2:aaaa::1')).toBe(await clientKey('2001:0DB8:1:2:bbbb:1:2:3'));
		expect(await clientKey('2001:db8::1')).toBe(await clientKey('2001:db8:0:0:9:9:9:9'));
		expect(await clientKey('2001:db8:1:3::1')).not.toBe(await clientKey('2001:db8:1:2::1'));
		expect(await clientKey('203.0.113.1')).not.toBe(await clientKey('203.0.113.2'));
		expect(await clientKey('203.0.113.1')).not.toContain('203');
	});
});

it('tells the client when to retry', () => {
	expect(retryAfterSeconds('burst')).toBe(60);
	expect(retryAfterSeconds('total', Date.parse('2026-01-01T23:00:00Z'))).toBe(3600);
});

describe('limited worker', () => {
	beforeEach(() => {
		fetchMock.activate();
		fetchMock.disableNetConnect();
	});
	afterEach(() => fetchMock.deactivate());

	const ask = (content: string, ip: string) =>
		SELF.fetch('https://example.com', { method: 'POST', body: JSON.stringify({ content }), headers: { 'CF-Connecting-IP': ip } });

	it('answers 429 with CORS after ten requests in a minute, before reaching OpenAI', async () => {
		fetchMock
			.get('https://api.openai.com')
			.intercept({ path: '/v1/responses', method: 'POST' })
			.reply(
				200,
				{ object: 'response', output: [{ type: 'message', content: [{ type: 'output_text', text: '{}' }] }] },
				{ headers: { 'content-type': 'application/json' } }
			)
			.times(10);

		const statuses = [];
		for (let i = 0; i < 10; i++) statuses.push((await ask('dune', '198.51.100.1')).status);
		expect(new Set(statuses)).toEqual(new Set([200]));

		const blocked = await ask('dune', '198.51.100.1');
		expect(blocked.status).toBe(429);
		expect(blocked.headers.get('Retry-After')).toBe('60');
		expect(blocked.headers.get('Access-Control-Allow-Origin')).toBe('*');
		expect(await blocked.json()).toEqual({ error: 'Too many requests', reason: 'burst' });
	});

	it('does not spend the limit on invalid requests', async () => {
		for (let i = 0; i < 12; i++) expect((await ask('', '198.51.100.2')).status).toBe(400);
	});
});
