/** null means the reader did not say it. Values are never estimated. */
export interface BookInfo {
	title: string | null;
	reading_time_minutes: number | null;
	from_page: number | null;
	to_page: number | null;
	pages_read: number | null;
	note: BookNote | null;
}

export interface BookNote {
	/** 'quote' is a passage from the book, 'note' the reader's own thought */
	kind: 'note' | 'quote';
	text: string;
}

type NumberField = Exclude<keyof BookInfo, 'title' | 'note'>;

const PAGE_FIELDS = ['from_page', 'to_page', 'pages_read'] as const;

const quoted = (type: 'string' | 'integer') => ({
	type: ['object', 'null'],
	additionalProperties: false,
	properties: { quote: { type: 'string' }, value: { type } },
	required: ['quote', 'value'],
});

export const schema = {
	type: 'object',
	additionalProperties: false,
	properties: {
		title: quoted('string'),
		reading_time_minutes: quoted('integer'),
		from_page: quoted('integer'),
		to_page: quoted('integer'),
		pages_read: quoted('integer'),
		note: {
			type: ['object', 'null'],
			additionalProperties: false,
			properties: { quote: { type: 'string' }, kind: { type: 'string', enum: ['note', 'quote'] } },
			required: ['quote', 'kind'],
		},
	},
	required: ['title', 'reading_time_minutes', 'from_page', 'to_page', 'pages_read', 'note'],
};

export const PROMPT = `You extract facts from one spoken sentence about a reading session. The sentence is a speech transcript in any language.

For each field return null, or an object with:
- quote: the exact words from the sentence that state it, copied character by character in the original language and script. Include the unit or the word next to the number, such as "page eleven" or "twenty minutes". In "page 11 to 15" the quote for to_page is "to 15". Quote the whole number: in "on birinci" it is "on birinci", not "birinci".
- value: what those words mean. Numbers may be digits, words or any numeral system; return a plain integer.

Fields:
- title: the book title. Fix capitalization and obvious speech errors, keep the language and script of the sentence, never translate it. Leave out the author.
- reading_time_minutes: how long the reader read, converted to minutes. "half an hour" is 30.
- from_page: the page where the reader started.
- to_page: the page where the reader stopped. "until page 40" and "I am now on page 40" are to_page 40.
- pages_read: how many pages were read, only when stated as an amount, such as "I read 30 pages".
- note: anything the reader says about the content of the book, with quote holding all of those words. kind is "quote" when the reader recites a passage from the book, and "note" for the reader's own thoughts, feelings or summary. You may add punctuation and capitals to it, but never change, add, translate or leave out words. Facts that belong to the other fields are not a note.

Never guess, estimate or calculate a missing value. If the sentence does not state a field, return null for it.
A greeting or small talk has no title.`;

/** Letters and digits only, so spacing, punctuation and case don't matter. */
function normalize(text: string): string {
	return text
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
}

/** Decimal digits of every script (Arabic, Devanagari, ...) as ASCII. */
function toAsciiDigits(text: string): string {
	return text.normalize('NFKC').replace(/\p{Nd}/gu, (digit) => {
		const code = digit.codePointAt(0)!;
		let value = 0;
		while (value < 9 && /\p{Nd}/u.test(String.fromCodePoint(code - value - 1))) value++;
		return String(value);
	});
}

/** The numbers written with digits in a text, "1,250" both as a whole and in parts. */
function digitsIn(text: string): number[] {
	const ascii = toAsciiDigits(text);
	return [...(ascii.match(/\d+/g) ?? []), ...(ascii.match(/\d{1,3}(?:[.,' ]\d{3})+/g) ?? []).map((n) => n.replace(/\D/g, ''))].map(Number);
}

/** When the quote contains digits, the value has to be one of those numbers. */
function matchesDigits(quote: string, value: number): boolean {
	const numbers = digitsIn(quote);
	return numbers.length === 0 || numbers.includes(value);
}

/**
 * Keep only what the reader really said. The model must quote the words behind every value,
 * and the quote has to occur in the sentence. This works the same in every language.
 */
export function toBookInfo(content: string, data: any): BookInfo {
	const sentence = normalize(content);

	const quoteOf = (field: keyof BookInfo): string => {
		const quote = typeof data?.[field]?.quote === 'string' ? normalize(data[field].quote) : '';
		return quote && sentence.includes(quote) ? quote : '';
	};
	const numberOf = (field: NumberField): number | null => {
		const value = data?.[field]?.value;
		return quoteOf(field) && typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
	};

	const titleQuote = quoteOf('title');
	let title = titleQuote && typeof data.title.value === 'string' ? data.title.value.trim() || null : null;
	// No character in common means the title was translated: use the words that were said
	if (title && ![...normalize(title)].some((char) => titleQuote.includes(char))) title = data.title.quote.trim();

	const info: BookInfo = {
		title,
		reading_time_minutes: numberOf('reading_time_minutes'),
		from_page: numberOf('from_page'),
		to_page: numberOf('to_page'),
		pages_read: numberOf('pages_read'),
		note: quoteOf('note') ? { kind: data.note.kind === 'quote' ? 'quote' : 'note', text: data.note.quote.trim() } : null,
	};

	const durationQuote = info.reading_time_minutes ? quoteOf('reading_time_minutes') : '';
	for (const field of PAGE_FIELDS) {
		const value = info[field];
		if (value === null) continue;
		// "twenty minutes" is not a page number
		const isDuration = durationQuote !== '' && durationQuote.includes(quoteOf(field));
		if (isDuration || !matchesDigits(data[field].quote, value)) info[field] = null;
	}

	// An amount only counts when it was said by itself, not worked out from the page numbers
	const amount = quoteOf('pages_read');
	const isPageNumber = [quoteOf('from_page'), quoteOf('to_page')].some((quote) => quote && (quote.includes(amount) || amount.includes(quote)));
	if (isPageNumber || (info.from_page && info.to_page)) info.pages_read = null;

	// The model sometimes rephrases its quote. A page still counts when its number is in the
	// sentence in digits, apart from the duration and the other page.
	let rest = content.normalize('NFKC');
	const duration = durationQuote ? String(data.reading_time_minutes.quote).normalize('NFKC').trim() : '';
	const at = duration ? rest.toLowerCase().indexOf(duration.toLowerCase()) : -1;
	if (at >= 0) rest = rest.slice(0, at) + ' ' + rest.slice(at + duration.length);
	const spoken = digitsIn(rest);
	const hasDuration = typeof data?.reading_time_minutes?.value === 'number';
	if (at >= 0 || !hasDuration) {
		for (const [field, other] of [['from_page', 'to_page'], ['to_page', 'from_page']] as const) {
			const value = data?.[field]?.value;
			if (info[field] === null && typeof value === 'number' && value > 0 && value !== info[other] && spoken.includes(value)) info[field] = value;
		}
		if (info.from_page && info.to_page) info.pages_read = null;
	}

	if (info.from_page && info.to_page && info.to_page < info.from_page) info.to_page = null;
	return info;
}
