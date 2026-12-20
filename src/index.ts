import OpenAI from 'openai';
import { BookInfo, PROMPT, schema, toBookInfo } from './book-info';
import { BookCatalog, normalizeQuery } from './books';
import { checkLimits, clientKey, LimitsEnv, retryAfterSeconds } from './limits';

export { DailyUsage } from './limits';
export { BookCatalog } from './books';

export interface Env extends LimitsEnv {
	OPENAI_API_KEY: string;
	BOOK_CATALOG: DurableObjectNamespace<BookCatalog>;
}

interface RequestBody {
	content: string;
}

const MODEL = 'gpt-4o-mini';
const MAX_CONTENT_LENGTH = 2000;
const TIMEOUT_MS = 15000;

let openaiClient: OpenAI | null = null;

function getOpenAI(apiKey: string): OpenAI {
	if (!openaiClient) {
		openaiClient = new OpenAI({
			apiKey,
		});
	}

	return openaiClient;
}

const corsHeaders = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
	'Access-Control-Allow-Headers': 'Content-Type',
};

const securityHeaders = {
	'Content-Type': 'application/json; charset=utf-8',
	'X-Content-Type-Options': 'nosniff',
	'X-Frame-Options': 'DENY',
	'Referrer-Policy': 'no-referrer',
	'Cache-Control': 'no-store',
};

function json(
	data: unknown,
	status = 200,
	headers: Record<string, string> = {}
): Response {
	return new Response(
		JSON.stringify(data),
		{
			status,
			headers: {
				...corsHeaders,
				...securityHeaders,
				...headers,
			},
		}
	);
}

function validateInput(
	body: unknown
): RequestBody {
	if (
		typeof body !== 'object' ||
		body === null
	) {
		throw new Error(
			'Request body must be an object'
		);
	}

	const { content } =
		body as Record<string, unknown>;

	if (
		typeof content !== 'string' ||
		!content.trim()
	) {
		throw new Error(
			'content is required'
		);
	}

	if (
		content.length >
		MAX_CONTENT_LENGTH
	) {
		throw new Error(
			'content too long'
		);
	}

	return {
		content: content.trim(),
	};
}

async function getBookInfo(
	content: string,
	apiKey: string
): Promise<BookInfo> {
	const openai =
		getOpenAI(apiKey);

	const controller =
		new AbortController();

	const timeout =
		setTimeout(
			() =>
				controller.abort(),
			TIMEOUT_MS
		);

	try {
		const response =
			await openai.responses.create(
				{
					model: MODEL,

					temperature: 0,

					max_output_tokens:
						1500,

					input: [
						{
							role: 'system',
							content:
								PROMPT,
						},
						{
							role: 'user',
							content,
						},
					],

					text: {
						format: {
							type: 'json_schema',
							name: 'book_info',
							strict: true,
							schema,
						},
					},
				},
				{
					signal:
						controller.signal,
				}
			);

		if (
			!response.output_text
		) {
			throw new Error(
				'Empty OpenAI response'
			);
		}

		const parsed =
			JSON.parse(
				response.output_text
			);

		return toBookInfo(
			content,
			parsed
		);
	} finally {
		clearTimeout(timeout);
	}
}

/** GET /books?q=title, author or ISBN */
async function searchBooks(url: URL, env: Env, ip: string): Promise<Response> {
	const query = normalizeQuery((url.searchParams.get('q') ?? '').slice(0, 200));
	if (query.length < 2) return json({ error: 'q is required' }, 400);

	const result = await env.BOOK_CATALOG.getByName('global').search(query, await clientKey(ip));
	if ('error' in result) {
		return result.error === 'busy' ? json(result, 429, { 'Retry-After': '10' }) : json(result, 502);
	}
	return json(result, 200, { 'Cache-Control': 'public, max-age=86400' });
}

export default {
	async fetch(
		request: Request,
		env: Env
	): Promise<Response> {
		if (
			request.method ===
			'OPTIONS'
		) {
			return new Response(
				null,
				{
					status: 204,
					headers:
						corsHeaders,
				}
			);
		}

		const url = new URL(request.url);
		const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
		if (request.method === 'GET' && url.pathname === '/books') {
			return searchBooks(url, env, ip);
		}

		if (
			request.method !==
			'POST'
		) {
			return json(
				{
					error:
						'Method not allowed',
				},
				405
			);
		}

		if (
			!env.OPENAI_API_KEY
		) {
			return json(
				{
					error:
						'Server misconfiguration',
				},
				500
			);
		}

		try {
			const body =
				await request.json();

			const {
				content,
			} =
				validateInput(
					body
				);

			const limited = await checkLimits(env, ip);
			if (limited) {
				console.warn(`Rate limited: ${limited}`);
				return json({ error: 'Too many requests', reason: limited }, 429, {
					'Retry-After': String(retryAfterSeconds(limited)),
				});
			}

			const result =
				await getBookInfo(
					content,
					env.OPENAI_API_KEY
				);

			return json(result);
		} catch (error) {
			console.error(error);

			const message =
				error instanceof Error
					? error.message
					: 'Internal Server Error';

			if (
				message ===
				'content is required' ||
				message ===
				'content too long' ||
				message ===
				'Request body must be an object'
			) {
				return json(
					{
						error:
							message,
					},
					400
				);
			}

			if (
				message.includes(
					'abort'
				)
			) {
				return json(
					{
						error:
							'OpenAI timeout',
					},
					504
				);
			}

			return json(
				{
					error:
						'Internal Server Error',
				},
				500
			);
		}
	},
} satisfies ExportedHandler<Env>;