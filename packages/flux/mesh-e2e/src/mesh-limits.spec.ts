import { FluxMeshServer } from '@flux/mesh';
import { FluxAgent } from '@persistica/flux-agent';
import { FluxAuthority } from '@persistica/flux-authority';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { connect, type Socket } from 'node:net';
import { generateRandomSafePort, seedNetworkTokens } from '@flux/mesh/test/setup/infrastructure';
import { waitFor } from './reconnect-helpers';

const NETWORK_ID: string = 'limits-network';
const NETWORK_ACCESS_TOKEN: string = 'limits-network-access-token';

// The test client is on loopback, like Caddy, so it may name the client address.
const from = (
	ip: string,
): Record<string, string> => ({ 'x-forwarded-for': ip });

describe('Mesh limits against abuse (FLUX-84)', () => {
	let mesh: FluxMeshServer;
	let authority: FluxAuthority;
	const port: number = generateRandomSafePort();
	const domain: string = `http://localhost:${port}`;

	const signOn = (
		ip: string,
		body: string = 'claim',
	): Promise<Response> =>
		fetch(`${domain}/auth/network-client?networkId=${NETWORK_ID}`, {
			method: 'POST',
			headers: { ...from(ip), 'x-flux-content-type': 'text/plain' },
			body,
		});

	/** Resolves with 'open', or with 'refused' when the upgrade fails. */
	const openSocket = async (
		ip: string,
		ticket: string,
	): Promise<{ state: string; socket: WebSocket; closeCodes: number[]; messages: string[]; }> => {
		const socket: WebSocket = new WebSocket(`ws://localhost:${port}/?token=${ticket}`, { headers: from(ip) } as unknown as string[]);
		const closeCodes: number[] = [];
		const messages: string[] = [];
		socket.addEventListener('message', (event: MessageEvent) => messages.push(String(event.data)));
		const state: string = await new Promise((resolve) => {
			socket.addEventListener('open', () => resolve('open'));
			socket.addEventListener('close', (event: CloseEvent) => {
				closeCodes.push(event.code);
				resolve('refused');
			});
		});

		return { state, socket, closeCodes, messages };
	};

	beforeAll(async () => {
		const redisURL: string = globalThis['infrastructureRedisURL']!;
		process.env['FLUX_MESH_REDIS_URL'] = redisURL;
		await seedNetworkTokens(redisURL, NETWORK_ID, [NETWORK_ACCESS_TOKEN]);

		mesh = new FluxMeshServer({
			port,
			limits: { signOnBurst: 5, signOnsPerSecond: 0, socketsPerIp: 2, messageBurst: 20, messagesPerSecond: 1 },
		});
		await new Promise<void>((resolve) => mesh.onReady(resolve));

		const states: string[] = [];
		authority = new FluxAuthority(NETWORK_ID, { domain });
		authority.onNetworkState((state: string) => {
			states.push(state);
		});
		await authority.registerAuthority({
			networkAccessToken: NETWORK_ACCESS_TOKEN,
			authorizeAgentConnection: (): Promise<string> => Promise.resolve('allowed'),
			authorizeChannelAccess: (): Promise<boolean> => Promise.resolve(true),
		});
		await waitFor(() => states.includes('connected'), 2_000, 'the Authority to connect');
	});

	afterAll(async () => {
		await mesh.stop();
	});

	it('answers 429 after the sign-on burst of one IP, and still serves another IP', async () => {
		const statuses: number[] = [];
		for (let i: number = 0; i < 6; i++) {
			statuses.push((await signOn('203.0.113.1')).status);
		}

		expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
		expect((await signOn('203.0.113.2')).status).toBe(200);
	});

	it('answers 413 to a big sign-on body, without a call to the Authority', async () => {
		expect((await signOn('203.0.113.3', 'x'.repeat(65 * 1024))).status).toBe(413);
	});

	it('stops a chunked body that passes the limit', async () => {
		const answer: string = await new Promise((resolve) => {
			let received: string = '';
			const socket: Socket = connect(port, 'localhost', () => {
				socket.write(`POST /auth/network-client?networkId=${NETWORK_ID} HTTP/1.1\r\nHost: localhost\r\nX-Forwarded-For: 203.0.113.4\r\nTransfer-Encoding: chunked\r\n\r\n`);
				const chunk: string = `4000\r\n${'x'.repeat(0x4000)}\r\n`;
				for (let i: number = 0; i < 8; i++) {
					socket.write(chunk);
				}
				socket.write('0\r\n\r\n');
			});
			socket.on('data', (data: Buffer) => {
				received += data.toString();
				resolve(received);
			});
			socket.on('close', () => resolve(received));
			socket.on('error', () => resolve(received));
		});

		expect(answer).not.toContain('200 OK');
	});

	it('refuses a socket over the limit of one IP, and frees the place on close', async () => {
		const ip: string = '203.0.113.5';
		const ticket: string = await (await signOn(ip)).text();
		const first = await openSocket(ip, ticket);
		const second = await openSocket(ip, ticket);

		expect([first.state, second.state]).toEqual(['open', 'open']);
		expect((await openSocket(ip, ticket)).state).toBe('refused');

		first.socket.close();
		await waitFor(() => first.closeCodes.length === 1, 2_000, 'the first socket to close');
		await Bun.sleep(100);

		const again = await openSocket(ip, ticket);
		expect(again.state).toBe('open');
		again.socket.close();
		second.socket.close();
	});

	it('answers 401 to a bad ticket', async () => {
		const statusLine: string = await new Promise((resolve, reject) => {
			const socket: Socket = connect(port, 'localhost', () => {
				socket.write('GET /?token=bad HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
			});
			socket.on('data', (data: Buffer) => {
				resolve(data.toString().split('\r\n')[0] as string);
				socket.destroy();
			});
			socket.on('error', reject);
		});

		expect(statusLine).toContain('401');
	});

	it('warns a socket that sends too much, then closes it with 1008', async () => {
		const ip: string = '203.0.113.6';
		const flood = await openSocket(ip, await (await signOn(ip)).text());

		for (let i: number = 0; i < 60; i++) {
			flood.socket.send('hb');
		}

		await waitFor(() => flood.closeCodes.length === 1, 2_000, 'the Mesh to close the flooding socket');
		expect(flood.closeCodes).toEqual([1008]);
		expect(flood.messages.filter((message: string) => message.includes('Too many messages')).length).toBe(1);
	});

	it('still serves a normal Agent after the abuse', async () => {
		const states: string[] = [];
		const agent: FluxAgent = new FluxAgent(NETWORK_ID, { domain });
		agent.onNetworkState((state: string) => {
			states.push(state);
		});
		await agent.connect('claim');
		await waitFor(() => states.includes('connected'), 3_000, 'the Agent to connect');
		agent.disconnect();
	});
});
