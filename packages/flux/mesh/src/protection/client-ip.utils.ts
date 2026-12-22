import { isIP } from 'node:net';

const PRIVATE_IP: RegExp = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd]|fe[89ab])/i;

const normalize = (
	ip: string,
): string => ip.trim().replace(/^::ffff:(?=\d+\.)/i, '');

/** The first four groups of an IPv6 address: one customer normally gets a whole /64. */
const prefix64 = (
	ip: string,
): string => {
	const parts: string[] = (ip.split('%')[0] as string).split('::');
	const head: string = parts[0] ?? '';
	const tail: string | undefined = parts.at(1);
	const headGroups: string[] = head ? head.split(':') : [];
	const tailGroups: string[] = tail ? tail.split(':') : [];
	const missing: number = tail === undefined ? 0 : Math.max(0, 8 - headGroups.length - tailGroups.length);

	return [...headGroups, ...new Array<string>(missing).fill('0'), ...tailGroups]
		.slice(0, 4)
		.map((group: string) => Number.parseInt(group, 16).toString(16))
		.join(':');
};

/**
 * The key that the limits count a client under, or `undefined` when the real
 * address is unknown.
 *
 * Only a proxy on a private address may name the client, and only its own (last)
 * `x-forwarded-for` entry counts: a client can send the earlier ones itself. When
 * that address is private too, many clients can share it (a second proxy, a LAN),
 * so there is no key and no limit per IP.
 */
export const clientKeyOf = (
	peerAddress: string | undefined,
	forwardedFor: string | null,
): string | undefined => {
	const peer: string = normalize(peerAddress ?? '');
	const ip: string = PRIVATE_IP.test(peer) ? normalize(forwardedFor?.split(',').at(-1) ?? '') : peer;
	const version: number = isIP(ip);

	if ((version === 0) || PRIVATE_IP.test(ip)) {
		return undefined;
	}

	return version === 4 ? ip : `${prefix64(ip)}::/64`;
};
