import { DurableObject } from 'cloudflare:workers';

export interface LimitsEnv {
	BURST_LIMITER: RateLimit;
	DAILY_USAGE: DurableObjectNamespace<DailyUsage>;
	DAILY_LIMIT_PER_CLIENT: number;
	DAILY_LIMIT_TOTAL: number;
}

export type LimitReason = 'burst' | 'client' | 'total';

/** Counts AI requests per UTC day. One object serves the whole world, so the total is exact. */
export class DailyUsage extends DurableObject {
	constructor(ctx: DurableObjectState, env: unknown) {
		super(ctx, env as never);
		ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS usage (day TEXT, key TEXT, count INTEGER NOT NULL, PRIMARY KEY (day, key))');
	}

	/** Count one request, or say which limit is reached. Refused requests are not counted. */
	take(client: string, perClient: number, total: number, day = new Date().toISOString().slice(0, 10)): LimitReason | null {
		const sql = this.ctx.storage.sql;
		const used = (key: string) =>
			sql.exec<{ count: number }>('SELECT count FROM usage WHERE day = ? AND key = ?', day, key).toArray()[0]?.count ?? 0;

		const totalUsed = used('total');
		if (totalUsed >= total) return 'total';
		if (used(client) >= perClient) return 'client';

		if (totalUsed === 0) sql.exec('DELETE FROM usage WHERE day <> ?', day);
		for (const key of ['total', client]) {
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
	const { success } = await env.BURST_LIMITER.limit({ key });
	if (!success) return 'burst';
	return env.DAILY_USAGE.getByName('global').take(key, env.DAILY_LIMIT_PER_CLIENT, env.DAILY_LIMIT_TOTAL);
}

export function retryAfterSeconds(reason: LimitReason, now = Date.now()): number {
	if (reason === 'burst') return 60;
	const day = 24 * 60 * 60 * 1000;
	return Math.ceil((day - (now % day)) / 1000);
}
