/**
 * Client side of the synchronized collection protocol (ADR-0008): opens one
 * handle per collection, routes the Mesh's messages to it, and opens every
 * handle again on a new socket, which asks the Authority again.
 *
 * The handle exists from the open on, so an op that arrives before the
 * snapshot waits in it instead of being lost.
 */

import {
	COLLECTION_CLOSE,
	COLLECTION_OPEN,
	type IAppliedElementOp,
	type TCollectionName,
	type TSnapshotElement,
	parseElementOp,
} from '@flux/shared/types';
import { PicoLogger } from '@utils/pico-logger';
import {
	type ICollectionTransport,
	FluxSynchronizedList,
	FluxSynchronizedObject,
} from './flux-synchronized-collection.class';
import type { ISynchronizedCollectionContract, TCollectionKind } from './synchronized-collection-contract';

type TSend = (message: string) => void;
type THandle = FluxSynchronizedList<unknown> | FluxSynchronizedObject<unknown>;

interface IOpening {
	readonly kind: TCollectionKind;
	readonly promise: Promise<THandle>;
	resolve(): void;
	reject(error: Error): void;
}

const OPEN_TIMEOUT_MS: number = 7_000;

export class CollectionStateManager {

	private readonly handles: Map<TCollectionName, THandle> = new Map();
	private readonly opening: Map<TCollectionName, IOpening> = new Map();
	// The snapshot pages received so far, per collection, with their sequence number.
	private readonly pages: Map<TCollectionName, { readonly seq: string; readonly elements: TSnapshotElement[]; }> = new Map();
	private readonly transport: ICollectionTransport;

	/** `send` reads the current socket each time: it changes on a reconnect. */
	constructor(
		private readonly _send: () => TSend | undefined,
	) {
		this.transport = {
			send: (message: string): boolean => {
				const send: TSend | undefined = this._send();
				send?.(message);

				return send !== undefined;
			},
			close: (name: TCollectionName): void => {
				if (this.handles.delete(name)) {
					this._send()?.(`${COLLECTION_CLOSE}:${name}`);
				}
			},
		};
	}

	/**
	 * Opens a collection: sends `sc-open` and resolves with the handle when the
	 * snapshot arrives. A second call gets the same handle. Rejects with
	 * `not-authorized` when the Authority refuses.
	 */
	public open<TKind extends TCollectionKind, TElement>(
		contract: ISynchronizedCollectionContract<TKind, TElement>,
	): Promise<THandle> {
		const name: TCollectionName = contract.name;
		const inFlight: IOpening | undefined = this.opening.get(name);

		if (inFlight) {
			return inFlight.kind === contract.kind
				? inFlight.promise
				: Promise.reject(new Error(`Collection '${name}' is already opening as a ${inFlight.kind}`));
		}

		const existing: THandle | undefined = this.handles.get(name);

		if (existing) {
			if (existing.contract.kind !== contract.kind) {
				return Promise.reject(new Error(`Collection '${name}' is already open as a ${existing.contract.kind}`));
			}

			return Promise.resolve(existing);
		}

		const send: TSend | undefined = this._send();

		if (!send) {
			return Promise.reject(new Error('Not connected'));
		}

		const handle: THandle = contract.kind === 'list'
			? new FluxSynchronizedList(contract as ISynchronizedCollectionContract<'list', unknown>, this.transport)
			: new FluxSynchronizedObject(contract as ISynchronizedCollectionContract<'object', unknown>, this.transport);
		this.handles.set(name, handle);

		let resolve!: (handle: THandle) => void;
		let reject!: (error: Error) => void;
		const promise: Promise<THandle> = new Promise<THandle>((resolve_, reject_) => {
			resolve = resolve_;
			reject = reject_;
		});
		const timeout: ReturnType<typeof setTimeout> = setTimeout(
			() => {
				// The Mesh may still add the member late: leave, so it sends no ops to a forgotten handle.
				this._send()?.(`${COLLECTION_CLOSE}:${name}`);
				this.fail(name, new Error(`Collection '${name}' did not open in time`), false);
			},
			OPEN_TIMEOUT_MS,
		);

		this.opening.set(name, {
			kind: contract.kind,
			promise,
			resolve: (): void => {
				clearTimeout(timeout);
				resolve(handle);
			},
			reject: (error: Error): void => {
				clearTimeout(timeout);
				reject(error);
			},
		});

		send(`${COLLECTION_OPEN}:${name}`);

		return promise;
	}

	/** The socket is new: every handle waits for a new snapshot, and the Authority is asked again. */
	public rejoin(
	): void {
		// Pages from the old socket never finish.
		this.pages.clear();
		const send: TSend | undefined = this._send();

		if (!send) {
			return;
		}

		for (const [name, handle] of this.handles) {
			if (!this.opening.has(name)) {
				handle.reopen();
				send(`${COLLECTION_OPEN}:${name}`);
			}
		}
	}

	/** The socket closed: reject the opens in flight, so a retry sends again. */
	public rejectPending(
	): void {
		for (const name of [...this.opening.keys()]) {
			this.fail(name, new Error('Disconnected'), false);
		}
	}

	// ****************************************************************************
	// *** Messages from the Mesh (without the package type)
	// ****************************************************************************

	/** `{name}:{seq}:{hash}:{elements}` */
	public onSnapshot(
		message: string,
	): void {
		const [name, seq, hash] = message.split(':', 3) as [TCollectionName, string, string];
		const handle: THandle | undefined = this.handles.get(name);

		if (!handle) {
			return;
		}

		// The Mesh sends a big snapshot in pages of about 1 MB (FLUX-73); `+:` marks a page that more follow.
		const rest: string = message.slice(name.length + seq.length + hash.length + 3);
		const more: boolean = rest.startsWith('+:');
		let page: TSnapshotElement[];

		try {
			page = JSON.parse(more ? rest.slice(2) : rest) as TSnapshotElement[];
		} catch (error) {
			const failure: Error = new Error(`Collection '${name}': the snapshot could not be read: ${String(error)}`);

			this.pages.delete(name);

			if (this.opening.has(name)) {
				this.fail(name, failure, false);
			} else {
				handle.deliverError(failure);
			}

			return;
		}

		// Pages of another snapshot (one that stopped half way) are not part of this one.
		const earlier = this.pages.get(name);
		const elements: TSnapshotElement[] = [...(earlier?.seq === seq ? earlier.elements : []), ...page];

		if (more) {
			this.pages.set(name, { seq, elements });

			return;
		}

		this.pages.delete(name);
		handle.loadSnapshot(Number(seq), hash, elements);

		const opening: IOpening | undefined = this.opening.get(name);
		this.opening.delete(name);
		opening?.resolve();
	}

	/** `{name}:{seq}:{code}:{id}:{pos}:{payload}` */
	public onOp(
		message: string,
	): void {
		const [name, seq] = message.split(':', 2) as [TCollectionName, string];
		const op: Omit<IAppliedElementOp, 'seq'> | undefined = parseElementOp(message.slice(name.length + seq.length + 2));

		if (!op) {
			PicoLogger.error(`Collection '${name}': an op from the Mesh could not be read`, 'collection');

			return;
		}

		this.handles.get(name)?.receiveOp({ ...op, seq: Number(seq) });
	}

	/** `{name}:{seq}:{hash}` */
	public onHash(
		message: string,
	): void {
		const [name, seq, hash] = message.split(':') as [TCollectionName, string, string];

		this.handles.get(name)?.receiveHash(Number(seq), hash);
	}

	/** `{op}:{name}:{reason}` */
	public onError(
		message: string,
	): void {
		const [operation = '', name = '', ...rest] = message.split(':');
		const reason: string = rest.join(':');
		const collectionName: TCollectionName = name as TCollectionName;

		// A snapshot that stopped half way never finishes.
		this.pages.delete(collectionName);

		// Any failure while it opens (refused, snapshot too large) fails the open with its reason.
		if (this.opening.has(collectionName)) {
			this.fail(collectionName, new Error(reason.split(':')[0]), false);

			return;
		}

		// A refused reopen after a reconnect: the handle is dead.
		if (operation === COLLECTION_OPEN) {
			this.fail(collectionName, new Error(reason), true);

			return;
		}

		const handle: THandle | undefined = this.handles.get(collectionName);

		if (!handle) {
			PicoLogger.error(`Collection request '${operation}' on '${name}' failed: ${reason}`, 'collection');

			return;
		}

		handle.receiveError(operation, reason);
	}

	// ****************************************************************************
	// *** Internal Helpers
	// ****************************************************************************

	// Forgets the handle; rejects its open, or reports on the open handle.
	private fail(
		name: TCollectionName,
		error: Error,
		report: boolean,
	): void {
		const handle: THandle | undefined = this.handles.get(name);
		this.handles.delete(name);
		this.pages.delete(name);
		handle?.dispose();

		if (report) {
			handle?.deliverError(error);
		}

		const opening: IOpening | undefined = this.opening.get(name);
		this.opening.delete(name);
		opening?.reject(error);
	}

}
