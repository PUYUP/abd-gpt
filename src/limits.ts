import { DurableObject } from 'cloudflare:workers';

export interface LimitsEnv {
	BURST_LIMITER: RateLimit;
	DAILY_USAGE: DurableObjectNamespace<DailyUsage>;
	MINUTE_LIMIT_PER_CLIENT: number;
	DAILY_LIMIT_PER_CLIENT: number;
	DAILY_LIMIT_TOTAL: number;
}

export type LimitReason = 'burst' | 'client' | 'total';

export interface Limits {
	minute: number;
	client: number;
	total: number;
}

/** Counts AI requests per minute and UTC day. One object serves the whole world, so the counts are exact. */
export class DailyUsage extends DurableObject {
	constructor(ctx: DurableObjectState, env: unknown) {
		super(ctx, env as never);
		ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS usage (day TEXT, key TEXT, count INTEGER NOT NULL, PRIMARY KEY (day, key))');
	}

	/** Count one request, or say which limit is reached. Refused requests are not counted. */
	take(client: string, limits: Limits, now = new Date().toISOString()): LimitReason | null {
		const day = now.slice(0, 10);
		const minute = `${client} ${now.slice(11, 16)}`;
		const sql = this.ctx.storage.sql;
		const used = (key: string) =>
			sql.exec<{ count: number }>('SELECT count FROM usage WHERE day = ? AND key = ?', day, key).toArray()[0]?.count ?? 0;

		const totalUsed = used('total');
		if (totalUsed >= limits.total) return 'total';
		if (used(client) >= limits.client) return 'client';
		if (used(minute) >= limits.minute) return 'burst';

		if (totalUsed === 0) sql.exec('DELETE FROM usage WHERE day <> ?', day);
		for (const key of ['total', client, minute]) {
			sql.exec('INSERT INTO usage VALUES (?, ?, 1) ON CONFLICT (day, key) DO UPDATE SET count = count + 1', day, key);
		}
		return null;
	}
}

/** One network per key: an IPv6 user controls a whole /64. Hashed, so no addresses are stored. */
export async function clientKey(ip: string): Promise<string> {
	let network = ip;
	if (ip.includes(':')) {
		const [head, tail = ''] = ip.toLowerCase().split('::');
		const left = head.split(':').filter(Boolean);
		const right = tail.split(':').filter(Boolean);
		const groups = ip.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
		network = groups
			.slice(0, 4)
			.map((group) => group.replace(/^0+(?=.)/, ''))
			.join(':');
	}
	const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(network));
	return [...new Uint8Array(hash).slice(0, 12)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** null when the request may go to the AI. */
export async function checkLimits(env: LimitsEnv, ip: string): Promise<LimitReason | null> {
	const key = await clientKey(ip);
	// Cheap first check, but approximate: it lets short bursts through, so the exact count follows
	const { success } = await env.BURST_LIMITER.limit({ key });
	if (!success) return 'burst';
	return env.DAILY_USAGE.getByName('global').take(key, {
		minute: env.MINUTE_LIMIT_PER_CLIENT,
		client: env.DAILY_LIMIT_PER_CLIENT,
		total: env.DAILY_LIMIT_TOTAL,
	});
}

export function retryAfterSeconds(reason: LimitReason, now = Date.now()): number {
	if (reason === 'burst') return 60;
	const day = 24 * 60 * 60 * 1000;
	return Math.ceil((day - (now % day)) / 1000);
}
