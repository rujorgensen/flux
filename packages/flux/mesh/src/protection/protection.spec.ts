import { describe, expect, it } from 'bun:test';
import { clientKeyOf } from './client-ip.utils';
import { DEFAULT_MESH_LIMITS, type IMessageBudget, MeshLimits } from './mesh-limits.class';
import { TokenBucket } from './token-bucket.class';

const IP: string = '203.0.113.7';

const limitsWith = (
	overrides: Partial<typeof DEFAULT_MESH_LIMITS>,
	isLogOnly: boolean = false,
): MeshLimits => new MeshLimits({ ...DEFAULT_MESH_LIMITS, ...overrides }, isLogOnly);

describe('clientKeyOf', () => {
	it('ignores a forwarded address from a peer that is not our proxy', () => {
		expect(clientKeyOf(IP, '198.51.100.1')).toBe(IP);
	});

	it('uses only the entry that the proxy added, not the ones a client sent', () => {
		expect(clientKeyOf('172.18.0.4', `198.51.100.1, ${IP}`)).toBe(IP);
		expect(clientKeyOf('::ffff:172.18.0.4', IP)).toBe(IP);
	});

	it('has no key when the real address is unknown', () => {
		expect(clientKeyOf('172.18.0.4', null)).toBeUndefined();
		expect(clientKeyOf('172.18.0.4', '10.0.0.1')).toBeUndefined();
		expect(clientKeyOf('172.18.0.4', 'nonsense')).toBeUndefined();
		expect(clientKeyOf(undefined, null)).toBeUndefined();
	});

	it('counts one IPv6 /64 as one client, in every notation', () => {
		const key: string = '2001:db8:0:1::/64';

		expect(clientKeyOf('2001:db8:0:1::5', null)).toBe(key);
		expect(clientKeyOf('2001:0DB8:0:1:aaaa:bbbb:cccc:dddd', null)).toBe(key);
		expect(clientKeyOf('2001:db8:0:2::5', null)).not.toBe(key);
		expect(clientKeyOf('2001:db8::5', null)).toBe('2001:db8:0:0::/64');
	});
});

describe('TokenBucket', () => {
	it('refuses when empty and refills with time, up to its capacity', () => {
		const bucket: TokenBucket = new TokenBucket(2, 1, 0);

		expect([bucket.tryTake(1, 0), bucket.tryTake(1, 0), bucket.tryTake(1, 0)]).toEqual([true, true, false]);
		expect(bucket.tryTake(1, 1_000)).toBe(true);
		expect(bucket.isFull(1_000)).toBe(false);
		expect(bucket.isFull(60_000)).toBe(true);
	});
});

describe('MeshLimits', () => {
	it('limits sign-ons per IP, and never a client without a key', () => {
		const limits: MeshLimits = limitsWith({ signOnBurst: 1, signOnsPerSecond: 0 });

		expect(limits.allowSignOn(IP)).toBe(true);
		expect(limits.allowSignOn(IP)).toBe(false);
		expect(limits.allowSignOn('198.51.100.1')).toBe(true);
		expect([limits.allowSignOn(undefined), limits.allowSignOn(undefined)]).toEqual([true, true]);
	});

	it('limits waiting sign-ons per network, and frees the place after a failure', async () => {
		const limits: MeshLimits = limitsWith({ pendingSignOnsPerNetwork: 1 });
		const gate: PromiseWithResolvers<string> = Promise.withResolvers<string>();
		const first: Promise<string | undefined> = limits.withPendingSignOn('a', () => gate.promise);

		expect(await limits.withPendingSignOn('a', () => Promise.resolve('second'))).toBeUndefined();
		expect(await limits.withPendingSignOn('b', () => Promise.resolve('other'))).toBe('other');

		gate.reject(new Error('refused'));
		await first.catch(() => undefined);
		expect(await limits.withPendingSignOn('a', () => Promise.resolve('third'))).toBe('third');
	});

	it('limits sockets per IP and per network, and frees the place on close', () => {
		const limits: MeshLimits = limitsWith({ socketsPerIp: 1, socketsPerNetwork: 2 });

		limits.socketOpened(IP, 'a');
		expect(limits.allowSocket(IP, 'b')).toBe(false);
		expect(limits.allowSocket('198.51.100.1', 'a')).toBe(true);

		limits.socketOpened(undefined, 'a');
		expect(limits.allowSocket('198.51.100.1', 'a')).toBe(false);

		limits.socketClosed(IP, 'a');
		expect(limits.allowSocket(IP, 'a')).toBe(true);
	});

	it('warns once, then closes a socket that goes on', () => {
		const limits: MeshLimits = limitsWith({ messageBurst: 2, messagesPerSecond: 0 });
		const budget: IMessageBudget = limits.createMessageBudget(false);
		const verdicts: string[] = Array.from({ length: 5 }, () => limits.chargeMessage(budget, 10, 'socket'));

		expect(verdicts).toEqual(['ok', 'ok', 'warn', 'ok', 'close']);
	});

	it('charges a big message more, and gives an Authority a bigger budget', () => {
		const limits: MeshLimits = limitsWith({ messageBurst: 2, messagesPerSecond: 0 });

		expect(limits.chargeMessage(limits.createMessageBudget(false), 32 * 1024, 'agent')).toBe('warn');
		expect(limits.chargeMessage(limits.createMessageBudget(true), 32 * 1024, 'authority')).toBe('ok');
	});

	it('refuses nothing in log-only mode', async () => {
		const limits: MeshLimits = limitsWith({ signOnBurst: 0, pendingSignOnsPerNetwork: 0, socketsPerIp: 0, socketsPerNetwork: 0, messageBurst: 0, messagesPerSecond: 0 }, true);

		expect(limits.allowSignOn(IP)).toBe(true);
		expect(limits.allowSocket(IP, 'a')).toBe(true);
		expect(await limits.withPendingSignOn('a', () => Promise.resolve('in'))).toBe('in');
		expect(limits.chargeMessage(limits.createMessageBudget(false), 10, 'socket')).toBe('ok');
	});
});
