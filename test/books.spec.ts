import { env, fetchMock, SELF } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BookCatalog, normalizeQuery, parseIsbn, toFoundBook } from '../src/books';

const catalog = (name: string) => (env as any).BOOK_CATALOG.getByName(name) as DurableObjectStub<BookCatalog>;
const doc = { title: 'Norwegian Wood', author_name: ['村上春樹'], first_publish_year: 1987, number_of_pages_median: 389, cover_i: 1 };

describe('helpers', () => {
	it('recognizes valid ISBNs only', () => {
		expect(parseIsbn('978-602-06-3317-6')).toBe('9786020633176');
		expect(parseIsbn('0-8044-2957-x')).toBe('080442957X');
		expect(parseIsbn('9786020633177')).toBeNull();
		expect(parseIsbn('8991234567890')).toBeNull();
	});

	it('normalizes searches without harming other scripts', () => {
		expect(normalizeQuery('  Laskar   PELANGI: "x" OR (y)* ')).toBe('laskar pelangi x y');
		expect(normalizeQuery('गोदान')).toBe('गोदान');
		expect(normalizeQuery("L'Étranger")).toBe("l'étranger");
	});

	it('prefers the matching edition', () => {
		const book = toFoundBook({ ...doc, editions: { docs: [{ title: 'ノルウェイの森', cover_i: 2 }] } }, { number_of_pages: 268, covers: [3] });
		expect(book).toEqual({ title: 'ノルウェイの森', author: '村上春樹', year: 1987, pages: 268, cover_id: 3 });
		expect(toFoundBook({ ...doc, editions: { docs: [{ title: 'ノルウェイの森', cover_i: 2 }] } }).cover_id).toBe(2);
		expect(toFoundBook({ title: 'X' })).toEqual({ title: 'X', author: null, year: null, pages: null, cover_id: null });
	});
});

describe('BookCatalog', () => {
	let requests: string[];
	const mock = (reply: (path: string) => { status: number; body: unknown }, times = 1) =>
		fetchMock
			.get('https://openlibrary.org')
			.intercept({ path: () => true })
			.reply((options) => {
				requests.push(decodeURIComponent(String(options.path)));
				const { status, body } = reply(String(options.path));
				return { statusCode: status, data: JSON.stringify(body), responseOptions: { headers: { 'content-type': 'application/json' } } };
			})
			.times(times);

	beforeEach(() => {
		requests = [];
		fetchMock.activate();
		fetchMock.disableNetConnect();
	});
	afterEach(() => fetchMock.deactivate());

	it('asks Open Library once for repeated and simultaneous searches', async () => {
		mock(() => ({ status: 200, body: { docs: [doc] } }));
		const stub = catalog('cache');
		await Promise.all([stub.search('wood', 'a'), stub.search('wood', 'b')]);
		const result = await stub.search('wood', 'c');
		expect(result).toEqual({ books: [expect.objectContaining({ title: 'Norwegian Wood' })] });
		expect(requests.length).toBe(1);
	});

	it('finishes an incomplete last word, a second after the first request', async () => {
		mock((path) => ({ status: 200, body: { docs: path.includes('pel*') || path.includes('pel%2A') ? [doc] : [] } }), 2);
		const start = Date.now();
		const result: any = await catalog('prefix').search('laskar pel', 'a');
		expect(result.books.length).toBe(1);
		expect(Date.now() - start).toBeGreaterThanOrEqual(950);
	});

	it('turns requests away when the queue is full', async () => {
		mock(() => ({ status: 200, body: { docs: [doc] } }), 5);
		const stub = catalog('queue');
		const results: any[] = await Promise.all(Array.from({ length: 8 }, (_, i) => stub.search(`book ${i}`, `c${i}`)));
		expect(results.filter((r) => r.books).length).toBe(5);
		expect(results.filter((r) => r.error === 'busy').length).toBe(3);
	});

	it('does not remember failures', async () => {
		mock(() => ({ status: 500, body: {} }));
		const stub = catalog('failure');
		expect(await stub.search('wood', 'a')).toEqual({ error: 'unavailable' });
		mock(() => ({ status: 200, body: { docs: [doc] } }));
		expect(((await stub.search('wood', 'a')) as any).books.length).toBe(1);
	});

	it('is available as GET /books', async () => {
		mock((path) => ({ status: 200, body: path.startsWith('/isbn') ? { number_of_pages: 351 } : { docs: [doc] } }), 2);
		const response = await SELF.fetch('https://example.com/books?q=978-602-06-3317-6');
		expect(response.status).toBe(200);
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
		expect(((await response.json()) as any).books[0].pages).toBe(351);
		expect((await SELF.fetch('https://example.com/books?q=')).status).toBe(400);
	});
});
