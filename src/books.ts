import { DurableObject } from 'cloudflare:workers';

export interface FoundBook {
	title: string;
	author: string | null;
	year: number | null;
	/** Exact for an ISBN, otherwise the median of all editions */
	pages: number | null;
	cover_id: number | null;
}

export type SearchResult = { books: FoundBook[] } | { error: 'busy' | 'unavailable' };

const API = 'https://openlibrary.org';
// the keys are needed for Open Library to include the editions
const FIELDS = 'key,title,author_name,first_publish_year,number_of_pages_median,cover_i,editions,editions.key,editions.title,editions.cover_i';
const RESULTS = 10;
const TIMEOUT_MS = 8000;

// Open Library allows 1 request a second to apps that don't identify themselves
const REQUEST_INTERVAL_MS = 1000;
const MAX_WAIT_MS = 4000;
const LOOKUPS_PER_CLIENT_PER_MINUTE = 20;

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_FOUND_MS = 30 * DAY_MS;
const KEEP_EMPTY_MS = DAY_MS;

/** ISBN-10 or ISBN-13 without separators, or null. */
export function parseIsbn(text: string): string | null {
	const isbn = text.replace(/[\s-]/g, '').toUpperCase();
	if (/^97[89]\d{10}$/.test(isbn)) {
		const sum = [...isbn].reduce((total, digit, i) => total + Number(digit) * (i % 2 ? 3 : 1), 0);
		return sum % 10 === 0 ? isbn : null;
	}
	if (/^\d{9}[\dX]$/.test(isbn)) {
		const sum = [...isbn].reduce((total, digit, i) => total + (digit === 'X' ? 10 : Number(digit)) * (10 - i), 0);
		return sum % 11 === 0 ? isbn : null;
	}
	return null;
}

/** Same key for the same search; also removes characters with a meaning in the search syntax. */
export function normalizeQuery(text: string): string {
	return (
		parseIsbn(text) ??
		text
			.normalize('NFC')
			.toLowerCase()
			.replace(/[^\p{L}\p{M}\p{N}'’.]+/gu, ' ')
			.replace(/\b(and|or|not)\b/g, ' ')
			.replace(/\s+/g, ' ')
			.trim()
	);
}

const positive = (value: unknown): number | null => (typeof value === 'number' && value > 0 ? Math.round(value) : null);

export function toFoundBook(doc: any, edition?: any): FoundBook {
	// the edition is in the language of the search, the work often is not
	const match = doc.editions?.docs?.[0];
	return {
		title: String(match?.title ?? doc.title ?? ''),
		author: doc.author_name?.slice(0, 2).join(', ') || null,
		year: positive(doc.first_publish_year),
		pages: positive(edition?.number_of_pages) ?? positive(doc.number_of_pages_median),
		cover_id: positive(edition?.covers?.[0]) ?? positive(match?.cover_i) ?? positive(doc.cover_i),
	};
}

class Busy extends Error {}

/** One object serves the whole world, so everyone shares its cache and its request rate. */
export class BookCatalog extends DurableObject {
	private nextRequestAt = 0;
	private running = new Map<string, Promise<FoundBook[]>>();
	private lookups = { minute: 0, perClient: new Map<string, number>() };

	constructor(ctx: DurableObjectState, env: unknown) {
		super(ctx, env as never);
		ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS searches (query TEXT PRIMARY KEY, books TEXT NOT NULL, expires INTEGER NOT NULL)');
		ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS searches_expires ON searches (expires)');
	}

	async search(query: string, client: string): Promise<SearchResult> {
		const cached = this.ctx.storage.sql
			.exec<{ books: string }>('SELECT books FROM searches WHERE query = ? AND expires > ?', query, Date.now())
			.toArray()[0];
		if (cached) return { books: JSON.parse(cached.books) };

		try {
			let lookup = this.running.get(query);
			if (!lookup) {
				this.countLookup(client);
				lookup = this.lookUp(query).finally(() => this.running.delete(query));
				this.running.set(query, lookup);
			}
			return { books: await lookup };
		} catch (error) {
			if (error instanceof Busy) return { error: 'busy' };
			console.error('Open Library failed:', error);
			return { error: 'unavailable' };
		}
	}

	private async lookUp(query: string): Promise<FoundBook[]> {
		const isbn = parseIsbn(query);
		let docs: any[];
		let edition: any;

		if (isbn) {
			docs = await this.searchDocs(`isbn:${isbn}`);
			if (docs.length > 0) edition = await this.request(`/isbn/${isbn}.json`).catch(() => null);
		} else {
			docs = await this.searchDocs(query);
			// the last word may still be unfinished
			if (docs.length === 0) docs = await this.searchDocs(`${query}*`);
		}

		const books = docs.map((doc) => toFoundBook(doc, edition)).filter((book) => book.title);
		const now = Date.now();
		const sql = this.ctx.storage.sql;
		sql.exec('DELETE FROM searches WHERE expires <= ?', now);
		sql.exec(
			'INSERT OR REPLACE INTO searches VALUES (?, ?, ?)',
			query,
			JSON.stringify(books),
			now + (books.length > 0 ? KEEP_FOUND_MS : KEEP_EMPTY_MS)
		);
		return books;
	}

	private async searchDocs(q: string): Promise<any[]> {
		const params = new URLSearchParams({ q, fields: FIELDS, limit: String(RESULTS) });
		return (await this.request(`/search.json?${params}`))?.docs ?? [];
	}

	private async request(path: string): Promise<any> {
		const now = Date.now();
		const wait = Math.max(0, this.nextRequestAt - now);
		if (wait > MAX_WAIT_MS) throw new Busy();
		this.nextRequestAt = now + wait + REQUEST_INTERVAL_MS;
		if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));

		const response = await fetch(API + path, { signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (response.status === 429) throw new Busy();
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return response.json();
	}

	private countLookup(client: string) {
		const minute = Math.floor(Date.now() / 60000);
		if (this.lookups.minute !== minute) this.lookups = { minute, perClient: new Map() };
		const count = this.lookups.perClient.get(client) ?? 0;
		if (count >= LOOKUPS_PER_CLIENT_PER_MINUTE) throw new Busy();
		this.lookups.perClient.set(client, count + 1);
	}
}
