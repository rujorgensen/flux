/**
 * Emitting events on the Redis client.
 */
import type { TClientId, TNetworkId_S } from '@flux/shared/types';
import type { RedisConnection } from '@flux/mesh';

export class NetworkAgentRedisEvents {

	constructor(
		private readonly _redisConnection: RedisConnection,
	) {}

	// ****************************************************************************
	// * Advertise Events
	// ****************************************************************************
	public advertiseAgentCountChange(
		networkId: TNetworkId_S,
		agentCount: number,
	): Promise<number> {
		return this._redisConnection
			.publishGlobal(
				networkId,
				`agent-count-change`,
				`${agentCount}`,
			);
	}

	public advertiseAgentCreated(
		networkId: TNetworkId_S,
		clientId: TClientId,
	): Promise<number> {
		return this._redisConnection
			.publishGlobal(
				networkId,
				`agent-created`,
				clientId,
			);
	}

	public advertiseAgentThroughput(
		networkId: TNetworkId_S,
		clientId: TClientId,
		bytes: number,
		packets: number,
	): Promise<number> {
		return this._redisConnection
			.publishGlobal(
				networkId,
				`agent-throughput`,
				JSON.stringify({
					clientId,
					bytes,
					packets,
				}),
			);
	}

	public advertiseAgentDeleted(
		networkId: TNetworkId_S,
		clientId: TClientId,
	): Promise<number> {
		return this._redisConnection
			.publishGlobal(
				networkId,
				`agent-deleted`,
				clientId,
			);
	}

	// ****************************************************************************
	// * Listen to Events
	// ****************************************************************************
	public onAgentCountChange(
		networkId: TNetworkId_S,
		callback: (
			agentCount: number,
		) => void,
	): Promise<void> {
		return this._redisConnection
			.subscribeGlobal(
				networkId,
				`agent-count-change`,
				(message) => {
					const agentCount = Number.parseInt(message);
					if (!Number.isNaN(agentCount)) {
						callback(agentCount);
					}
				},
			);
	}

	public onAgentThroughput(
		networkId: TNetworkId_S,
		callback: (
			clientId: TClientId,
			bytes: number,
			packets: number,
		) => void,
	): Promise<void> {
		return this._redisConnection
			.subscribeGlobal(
				networkId,
				`agent-throughput`,
				(message) => {
					try {
						const parsed = JSON.parse(message) as { clientId: TClientId; bytes: number; packets: number; };
						callback(parsed.clientId, parsed.bytes, parsed.packets);
					} catch (error) {
						console.error('Failed to parse agent throughput event:', message, error);
					}
				},
			);
	}

	public onAgentCreated(
		networkId: TNetworkId_S,
		callback: (
			clientId: TClientId,
		) => void,
	): Promise<void> {
		return this._redisConnection
			.subscribeGlobal(
				networkId,
				`agent-created`,
				(message) => {
					callback(message as TClientId);
				},
			);
	}

	public onAgentDeleted(
		networkId: TNetworkId_S,
		callback: (
			clientId: TClientId,
		) => void,
	): Promise<void> {
		return this._redisConnection
			.subscribeGlobal(
				networkId,
				`agent-deleted`,
				(message) => {
					callback(message as TClientId);
				},
			);
	}

}
