import { describe, expect, it } from 'vitest';
import { toBookInfo } from '../src/book-info';

const q = (quote: string, value: string | number) => ({ quote, value });
const empty = { title: null, reading_time_minutes: null, from_page: null, to_page: null, pages_read: null, note: null };

describe('toBookInfo', () => {
	it.each([
		['laskar pelangi halaman sebelas sampai lima belas dua puluh menit', 'halaman sebelas', 'lima belas', 'dua puluh menit'],
		['harry potter from page eleven to fifteen for twenty minutes', 'page eleven', 'to fifteen', 'twenty minutes'],
		['ノルウェイの森 十一ページから十五ページまで 二十分', '十一ページ', '十五ページ', '二十分'],
		['الأيام من صفحة ١١ إلى ١٥ عشرون دقيقة', 'صفحة ١١', '١٥', 'عشرون دقيقة'],
		['गोदान पेज ग्यारह से पंद्रह तक बीस मिनट', 'पेज ग्यारह', 'पंद्रह', 'बीस मिनट'],
	])('accepts spoken numbers in any language (%#)', (content, from, to, time) => {
		expect(toBookInfo(content, { ...empty, from_page: q(from, 11), to_page: q(to, 15), reading_time_minutes: q(time, 20) })).toEqual({
			...empty, from_page: 11, to_page: 15, reading_time_minutes: 20,
		});
	});

	it('drops values whose quote was never said', () => {
		expect(toBookInfo('selamat pagi', { ...empty, title: q('Laskar Pelangi', 'Laskar Pelangi'), to_page: q('page 40', 40) })).toEqual(empty);
	});

	it('does not use the duration as a page', () => {
		const info = toBookInfo('der prozess zwanzig minuten gelesen', {
			...empty, title: q('der prozess', 'Der Prozess'), reading_time_minutes: q('zwanzig minuten', 20), to_page: q('zwanzig', 20),
		});
		expect(info).toEqual({ ...empty, title: 'Der Prozess', reading_time_minutes: 20 });
	});

	it('only keeps an amount of pages that was said by itself', () => {
		expect(toBookInfo('page 11 to 15', { ...empty, from_page: q('page 11', 11), to_page: q('15', 15), pages_read: q('11 to 15', 5) })).toEqual({
			...empty, from_page: 11, to_page: 15,
		});
		expect(toBookInfo('I read ten pages', { ...empty, pages_read: q('ten pages', 10) }).pages_read).toBe(10);
		expect(toBookInfo('until page ten', { ...empty, to_page: q('page ten', 10), pages_read: q('page ten', 10) }).pages_read).toBeNull();
	});

	it('keeps a spoken note word for word', () => {
		const said = 'dune page 5 to 9 the desert feels alive to me';
		expect(toBookInfo(said, { ...empty, note: { quote: 'The desert feels alive to me.', kind: 'note' } }).note).toEqual({ kind: 'note', text: 'The desert feels alive to me.' });
		expect(toBookInfo(said, { ...empty, note: { quote: 'The desert is beautiful', kind: 'note' } }).note).toBeNull();
	});

	it('accepts a page in digits when the model rephrased its quote, but never the duration', () => {
		const time = q('20 menit', 20);
		expect(toBookInfo('dune halaman 11 sampai 15 20 menit', { ...empty, from_page: q('halaman 11', 11), to_page: q('halaman 15', 15), reading_time_minutes: time })).toEqual({
			...empty, from_page: 11, to_page: 15, reading_time_minutes: 20,
		});
		expect(toBookInfo('dune 20 menit', { ...empty, to_page: q('halaman 20', 20), reading_time_minutes: time }).to_page).toBeNull();
		expect(toBookInfo('dune 20 menit', { ...empty, to_page: q('halaman 20', 20), reading_time_minutes: q('20 minutes', 20) }).to_page).toBeNull();
	});

	it('does not translate the title', () => {
		expect(toBookInfo('채식주의자 이십 분', { ...empty, title: q('채식주의자', 'The Vegetarian') }).title).toBe('채식주의자');
	});

	it('checks digits of any script against the value', () => {
		expect(toBookInfo('पेज ४० तक', { ...empty, to_page: q('पेज ४०', 40) }).to_page).toBe(40);
		expect(toBookInfo('पेज ४० तक', { ...empty, to_page: q('पेज ४०', 45) }).to_page).toBeNull();
		expect(toBookInfo('until page 1,250', { ...empty, to_page: q('page 1,250', 1250) }).to_page).toBe(1250);
	});

	it('ignores case and punctuation in quotes, and rejects a reversed range', () => {
		expect(toBookInfo("L'Étranger, page 40", { ...empty, title: q('l étranger', "L'Étranger") }).title).toBe("L'Étranger");
		expect(toBookInfo('page 50 to 5', { ...empty, from_page: q('page 50', 50), to_page: q('5', 5) })).toEqual({ ...empty, from_page: 50 });
	});
});
