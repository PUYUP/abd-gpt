import { fetchMock, SELF } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseRecapRequest } from '../src/recap';

const note = (text: string) => ({ kind: 'note', text, page: 3 });

describe('parseRecapRequest', () => {
	it('keeps the newest notes in order within the limits', () => {
		const many = parseRecapRequest({ title: 'Dune', notes: Array.from({ length: 80 }, (_, i) => note(`n${i}`)) })!;
		expect(many.notes.length).toBe(60);
		expect([many.notes[0].text, many.notes[59].text]).toEqual(['n20', 'n79']);
		const long = parseRecapRequest({ title: 'Dune', notes: Array.from({ length: 20 }, () => note('x'.repeat(5000))) })!;
		expect(long.notes.length).toBe(6);
		expect(long.notes[0].text.length).toBe(1500);
	});

	it('rejects requests without usable notes', () => {
		expect(parseRecapRequest({ title: 'Dune', notes: [{ text: ' ' }, 5, null] })).toBeNull();
		expect(parseRecapRequest({ notes: [note('a')] })).toBeNull();
		expect(parseRecapRequest(null)).toBeNull();
	});
});

describe('POST /recap', () => {
	beforeEach(() => {
		fetchMock.activate();
		fetchMock.disableNetConnect();
	});
	afterEach(() => fetchMock.deactivate());

	it('answers with a recap, and refuses bad input without calling the AI', async () => {
		const ask = (body: unknown) =>
			SELF.fetch('https://example.com/recap', { method: 'POST', body: JSON.stringify(body), headers: { 'CF-Connecting-IP': '198.51.100.77' } });
		expect((await ask({ title: 'Dune', notes: [] })).status).toBe(400);
		fetchMock
			.get('https://api.openai.com')
			.intercept({ path: '/v1/responses', method: 'POST' })
			.reply(200, { object: 'response', output: [{ type: 'message', content: [{ type: 'output_text', text: '{"recap":" You liked the desert. "}' }] }] }, { headers: { 'content-type': 'application/json' } });
		const response = await ask({ title: 'Dune', notes: [note('The desert')] });
		expect(await response.json()).toEqual({ recap: 'You liked the desert.' });
	});
});
