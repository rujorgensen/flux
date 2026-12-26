import { RedisClient } from 'bun';
import { beforeAll, afterAll } from 'bun:test';
import {
	RedisContainer,
} from '@testcontainers/redis';
import {
	Wait,
} from 'testcontainers';

declare global {
	var infrastructureRedisURL: string | null;
}

interface ITestRedis {
	url: string;
	stop: () => Promise<unknown>;
}

// Where Docker is not available, this names a local `redis-server` program to use instead of a container
const redisServerPath: string = process.env['TEST_REDIS_SERVER'] ?? '';

let testRedis: ITestRedis | null = null;
beforeAll(async () => {
	// global setup
	console.info('🛠️\tSetting up test infrastructure...');

	testRedis ??= redisServerPath === '' ? await startRedisContainer() : await startRedisServer();
	globalThis['infrastructureRedisURL'] = testRedis.url;

	if (await testRedisConnection(globalThis['infrastructureRedisURL'])) {
		console.info(`✅\tRedis is ready at ${globalThis['infrastructureRedisURL']} for testing`);
	} else {
		throw new Error(`💀\tRedis is NOT running ${globalThis['infrastructureRedisURL']}`);
	}

	// Allow pulling the image if needed
}, { timeout: 60_000 });

afterAll(async () => {
	console.log('Tearing down test infrastructure...');
	await testRedis?.stop();

	testRedis = null;
});

async function startRedisContainer(
): Promise<ITestRedis> {
	const container = await new RedisContainer('redis:8.6.0')
		.withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
		.start();

	return { url: container.getConnectionUrl(), stop: () => container.stop() };
}

/**
 * One server for each test run, because the tests use FLUSHALL and pub/sub, which reach across databases.
 */
async function startRedisServer(
): Promise<ITestRedis> {
	const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => undefined } });
	const port: number = probe.port;

	probe.stop(true);

	const server = Bun.spawn(
		[redisServerPath, '--bind', '127.0.0.1', '--port', String(port), '--save', '', '--appendonly', 'no'],
		{ stdout: 'pipe', stderr: 'inherit' },
	);
	const decoder = new TextDecoder();
	let log = '';

	for await (const chunk of server.stdout) {
		log += decoder.decode(chunk, { stream: true });

		if (log.includes('Ready to accept connections')) {
			return {
				url: `redis://127.0.0.1:${port}`,
				stop: () => {
					server.kill();

					return server.exited;
				},
			};
		}
	}

	throw new Error(`💀\t${redisServerPath} did not start: ${log}`);
}

/**
 * Test if Redis is running at url.
 */
async function testRedisConnection(
	url: string,
): Promise<boolean> {
	try {
		const client = new RedisClient(url);

		await client.connect();

		if (client.connected) {
			client.close();

			return true;
		}

		return false;
	} catch (e) {
		console.error(e instanceof Error ? e.message : e);

		return false;
	}
}
