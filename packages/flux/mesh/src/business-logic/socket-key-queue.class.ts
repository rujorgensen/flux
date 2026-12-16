import type { TConnectedClientSocket } from '../connected-client-socket.types';

/**
 * Runs the requests of one socket on one key one at a time, in arrival order,
 * so a leave cannot overtake its join. Requests on other keys or sockets run in
 * parallel. The task must never reject, or the queue of its key breaks.
 */
export class SocketKeyQueue {

	// The last queued task of each socket, per key.
	private readonly queues: WeakMap<TConnectedClientSocket, Map<string, Promise<void>>> = new WeakMap();

	public run(
		ws: TConnectedClientSocket,
		key: string,
		task: () => Promise<void>,
	): Promise<void> {
		const queues: Map<string, Promise<void>> = this.queues.get(ws) ?? new Map();
		this.queues.set(ws, queues);

		const queued: Promise<void> = (queues.get(key) ?? Promise.resolve()).then(task);

		queues.set(key, queued);
		void queued.then(() => {
			if (queues.get(key) === queued) {
				queues.delete(key);
			}
		});

		return queued;
	}

}
