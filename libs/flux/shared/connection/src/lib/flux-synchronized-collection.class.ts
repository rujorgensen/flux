/**
 * The local copy of a Synchronized List or Object (ADR-0008).
 *
 * - The confirmed state is the Mesh's snapshot plus every applied op, in
 *   sequence order. An op that arrives early waits; a gap that stays open for
 *   GAP_WAIT_MS asks for the snapshot again.
 * - A local write shows at once: it waits in `pending` on top of the confirmed
 *   state until the Mesh sends it back with its sequence number. An op that the
 *   Mesh drops (an update or delete of an element another member deleted)
 *   leaves `pending` when the confirmed state shows the element is gone.
 * - The hash check compares the confirmed state with the Mesh's snapshot every
 *   `hashCheckMs` or `hashCheckOps` ops, and a mismatch asks for the snapshot.
 *
 * The Mesh orders everything: a member never resolves a conflict itself.
 */

import {
	COLLECTION_HASH,
	COLLECTION_OP,
	COLLECTION_READ,
	ELEMENT_DELETE,
	ELEMENT_INSERT,
	ELEMENT_UPDATE,
	type IAppliedElementOp,
	type TCollectionName,
	type TElementId,
	type TElementOpCode,
	type TSnapshotElement,
	hashElements,
	isElementId,
} from '@flux/shared/types';
import { nanoid } from 'nanoid';
import { positionBetween } from './fractional-position.utils';
import type { ISynchronizedCollectionContract, TCollectionKind } from './synchronized-collection-contract';

// How long an early op waits for the ops before it, before a full re-read.
const GAP_WAIT_MS: number = 1_000;

interface IElement {
	readonly pos: string;
	readonly payload: string;
	readonly value: unknown;
}

// A local write keeps its decoded value, so the view does not decode it again.
type TOp = Omit<IAppliedElementOp, 'seq'> & { readonly value?: unknown; };

export type TCollectionErrorListener = (error: Error) => void;

/** What a handle needs from the connection: send a message on the current socket, and forget the handle. */
export interface ICollectionTransport {
	send(message: string): void;
	close(name: TCollectionName): void;
}

abstract class FluxSynchronizedCollection<TKind extends TCollectionKind, TElement, TView> {

	private confirmed: Map<TElementId, IElement> = new Map();
	private seq: number = 0;
	private loaded: boolean = false;
	private readonly early: Map<number, IAppliedElementOp> = new Map();
	private pending: TOp[] = [];
	private gapTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly hashTimer: ReturnType<typeof setInterval>;
	private opsSinceHashCheck: number = 0;
	private view: TView;
	private readonly valueListeners: Set<(view: TView) => void> = new Set();
	private readonly errorListeners: Set<TCollectionErrorListener> = new Set();

	constructor(
		public readonly contract: ISynchronizedCollectionContract<TKind, TElement>,
		private readonly _transport: ICollectionTransport,
	) {
		this.view = this.buildView([]);
		this.hashTimer = setInterval(() => this.checkHash(), contract.hashCheckMs);
		// A pending check must not keep a Node or Bun process alive.
		(this.hashTimer as { unref?: () => void; }).unref?.();
	}

	/** Calls back with the current value at once, then on every change. */
	public value(
		cb: (view: TView) => void,
	): void {
		this.valueListeners.add(cb);

		if (this.loaded) {
			cb(this.view);
		}
	}

	/**
	 * Reports refused writes, a snapshot too large to send, and elements that the
	 * codec cannot read or that fail the schema. Never a silent drop.
	 */
	public onError(
		cb: TCollectionErrorListener,
	): void {
		this.errorListeners.add(cb);
	}

	/** Stops receiving ops and closes the handle. */
	public close(
	): void {
		this.dispose();
		this._transport.close(this.contract.name);
	}

	// ****************************************************************************
	// *** Internal: the state manager feeds these
	// ****************************************************************************

	/** @internal The snapshot arrived, on open, on a re-read or after a reconnect. */
	public loadSnapshot(
		seq: number,
		hash: string,
		elements: TSnapshotElement[],
	): void {
		if (hashElements(elements) !== hash) {
			this.deliverError(new Error(`Collection '${this.contract.name}': the snapshot does not match its hash`));
		}

		this.confirmed = new Map(elements.map(([id, pos, payload]): [TElementId, IElement] => [id, this.element(pos, payload)]));
		this.seq = seq;
		this.loaded = true;

		// Drop the local writes the snapshot already shows: their op is older than the snapshot.
		this.pending = this.pending.filter((op: TOp): boolean => !this.showsOp(op));

		this.drain();
		this.emit();
	}

	/** @internal An op the Mesh applied. */
	public receiveOp(
		op: IAppliedElementOp,
	): void {
		if (op.seq <= this.seq) {
			return;
		}

		this.early.set(op.seq, op);

		if (this.loaded) {
			this.drain();
			this.emit();
		}
	}

	/** @internal The Mesh's hash at its sequence number. Only comparable when this copy is at the same number. */
	public receiveHash(
		seq: number,
		hash: string,
	): void {
		if ((seq === this.seq) && (hash !== hashElements(this.snapshotElements()))) {
			this._transport.send(`${COLLECTION_READ}:${this.contract.name}`);
		}
	}

	/** @internal A request failed. A refused op is the oldest local write, as the Mesh answers in order. */
	public receiveError(
		operation: string,
		reason: string,
	): void {
		if (operation === COLLECTION_OP) {
			this.pending.shift();
			this.emit();
		}

		this.deliverError(new Error(reason));
	}

	/** @internal The socket is new: wait for the snapshot again. Local writes sent on the old socket are lost or in it. */
	public reopen(
	): void {
		this.loaded = false;
		this.early.clear();
		this.pending = [];
		clearTimeout(this.gapTimer);
	}

	/** @internal Stops the timers. */
	public dispose(
	): void {
		clearInterval(this.hashTimer);
		clearTimeout(this.gapTimer);
	}

	public deliverError(
		error: Error,
	): void {
		for (const cb of this.errorListeners) {
			cb(error);
		}
	}

	// ****************************************************************************
	// *** For the List and Object handles
	// ****************************************************************************

	protected abstract buildView(
		entries: [TElementId, IElement][],
	): TView;

	/** The view's entries in list order: confirmed state plus local writes, without unreadable elements. */
	protected entries(
	): [TElementId, IElement][] {
		const merged: Map<TElementId, IElement> = new Map(this.confirmed);

		for (const op of this.pending) {
			applyTo(merged, op, { pos: op.pos, payload: op.payload, value: op.value });
		}

		return [...merged].filter(([, element]) => element.value !== INVALID).sort(([idA, a], [idB, b]) => (a.pos === b.pos ? (idA < idB ? -1 : 1) : (a.pos < b.pos ? -1 : 1)));
	}

	protected currentView(
	): TView {
		return this.view;
	}

	/** Sends a local write and shows it at once. */
	protected write(
		code: TElementOpCode,
		id: TElementId,
		pos: string,
		value: TElement | undefined,
	): void {
		const payload: string = value === undefined ? '' : this.contract.encode(value);

		this._transport.send(`${COLLECTION_OP}:${this.contract.name}:${code}:${id}:${pos}:${payload}`);
		this.pending.push({ code, id, pos, payload, value });
		this.emit();
	}

	protected newId(
	): TElementId {
		return nanoid(12) as TElementId;
	}

	// ****************************************************************************
	// *** Internal Helpers
	// ****************************************************************************

	// Applies the ops that follow on without a gap, and waits for a missing one.
	private drain(
	): void {
		for (const seq of this.early.keys()) {
			if (seq <= this.seq) {
				this.early.delete(seq);
			}
		}

		let next: IAppliedElementOp | undefined = this.early.get(this.seq + 1);

		while (next) {
			this.early.delete(next.seq);
			this.applyConfirmed(next);
			this.seq = next.seq;
			next = this.early.get(this.seq + 1);
		}

		clearTimeout(this.gapTimer);
		this.gapTimer = undefined;

		if (this.early.size > 0) {
			this.gapTimer = setTimeout(() => this._transport.send(`${COLLECTION_READ}:${this.contract.name}`), GAP_WAIT_MS);
		}
	}

	private applyConfirmed(
		op: IAppliedElementOp,
	): void {
		applyTo(this.confirmed, op, this.element(op.pos, op.payload));

		// This member's own write came back: it is confirmed now.
		const own: number = this.pending.findIndex((p: TOp): boolean => (p.code === op.code) && (p.id === op.id) && (p.pos === op.pos) && (p.payload === op.payload));

		if (own !== -1) {
			this.pending.splice(own, 1);
		}

		// The Mesh drops an update or delete of an element that is gone: so does this copy.
		const inserted: Set<TElementId> = new Set();
		this.pending = this.pending.filter((p: TOp): boolean => {
			if (p.code === ELEMENT_INSERT) {
				inserted.add(p.id);

				return true;
			}

			return this.confirmed.has(p.id) || inserted.has(p.id);
		});

		this.opsSinceHashCheck++;

		if (this.opsSinceHashCheck >= this.contract.hashCheckOps) {
			this.checkHash();
		}
	}

	private checkHash(
	): void {
		this.opsSinceHashCheck = 0;

		if (this.loaded) {
			this._transport.send(`${COLLECTION_HASH}:${this.contract.name}`);
		}
	}

	// Whether the confirmed state already shows the effect of a local write.
	private showsOp(
		op: TOp,
	): boolean {
		const current: IElement | undefined = this.confirmed.get(op.id);

		if (op.code === ELEMENT_INSERT) {
			return (current?.pos === op.pos) && (current.payload === op.payload);
		}

		// An update shows when its payload is there, or when the element is gone (the Mesh drops it).
		return (current === undefined) || ((op.code === ELEMENT_UPDATE) && (current.payload === op.payload));
	}

	private snapshotElements(
	): TSnapshotElement[] {
		return [...this.confirmed].map(([id, element]): TSnapshotElement => [id, element.pos, element.payload]);
	}

	// Decodes and checks one payload. A failure is a loud report, and the element
	// stays out of the view but in the hash, so the copy still matches the Mesh.
	private element(
		pos: string,
		payload: string,
	): IElement {
		let value: unknown = INVALID;

		try {
			const decoded: unknown = this.contract.decode(payload);

			if (this.contract.check(decoded)) {
				value = decoded;
			} else {
				this.deliverError(new Error(`Collection '${this.contract.name}': the element does not match the schema of the contract: '${payload}'`));
			}
		} catch (error) {
			this.deliverError(new Error(`Collection '${this.contract.name}': the element could not be decoded: ${error instanceof Error ? error.message : String(error)}`));
		}

		return { pos, payload, value };
	}

	private emit(
	): void {
		if (!this.loaded) {
			return;
		}

		this.view = this.buildView(this.entries());

		for (const cb of this.valueListeners) {
			cb(this.view);
		}
	}

}

const INVALID: unique symbol = Symbol('invalid');

// The same rules as the Mesh's apply script: insert replaces, update keeps the
// position and needs the element, delete removes.
const applyTo = (
	elements: Map<TElementId, IElement>,
	op: TOp,
	element: IElement,
): void => {
	const current: IElement | undefined = elements.get(op.id);

	if (op.code === ELEMENT_INSERT) {
		elements.set(op.id, element);
	} else if (op.code === ELEMENT_UPDATE) {
		if (current) {
			elements.set(op.id, { ...element, pos: current.pos });
		}
	} else {
		elements.delete(op.id);
	}
};

/**
 * A Synchronized List (ADR-0008). Positions are indexes into the current view;
 * a write between two members can race on intent, but every member ends with
 * the same list.
 */
export class FluxSynchronizedList<TElement> extends FluxSynchronizedCollection<'list', TElement, readonly TElement[]> {

	/** The current elements, in order. */
	public get items(
	): readonly TElement[] {
		return this.currentView();
	}

	/** Appends an element. */
	public push(
		value: TElement,
	): void {
		this.insertAt(this.entries().length, value);
	}

	/** Inserts an element before `index`; `index` = length appends. */
	public insertAt(
		index: number,
		value: TElement,
	): void {
		const entries: [TElementId, IElement][] = this.entries();
		this.assertIndex(index, entries.length + 1);

		const before: string = entries[index - 1]?.[1].pos ?? '';
		let after: string = entries[index]?.[1].pos ?? '';

		// Two neighbors share a position after a race: the new element goes after the first.
		if ((after !== '') && (after <= before)) {
			after = '';
		}

		this.write(ELEMENT_INSERT, this.newId(), positionBetween(before, after), value);
	}

	/** Replaces the element at `index`. */
	public updateAt(
		index: number,
		value: TElement,
	): void {
		this.write(ELEMENT_UPDATE, this.idAt(index), '', value);
	}

	/** Removes the element at `index`. */
	public removeAt(
		index: number,
	): void {
		this.write(ELEMENT_DELETE, this.idAt(index), '', undefined);
	}

	protected buildView(
		entries: [TElementId, IElement][],
	): readonly TElement[] {
		return entries.map(([, element]) => element.value as TElement);
	}

	private idAt(
		index: number,
	): TElementId {
		const entries: [TElementId, IElement][] = this.entries();
		this.assertIndex(index, entries.length);

		return entries[index]![0];
	}

	private assertIndex(
		index: number,
		length: number,
	): void {
		if (!Number.isInteger(index) || (index < 0) || (index >= length)) {
			throw new RangeError(`Collection '${this.contract.name}': index ${index} is out of range`);
		}
	}

}

/** A Synchronized Object (ADR-0008): named properties, the last write to a name wins. */
export class FluxSynchronizedObject<TElement> extends FluxSynchronizedCollection<'object', TElement, Readonly<Record<string, TElement>>> {

	/** The current properties. */
	public get properties(
	): Readonly<Record<string, TElement>> {
		return this.currentView();
	}

	/** Sets a property. A name holds letters, numbers, `_` and `-`, at most 100 characters. */
	public set(
		name: string,
		value: TElement,
	): void {
		this.write(ELEMENT_INSERT, this.assertName(name), '', value);
	}

	/** Removes a property. */
	public delete(
		name: string,
	): void {
		this.write(ELEMENT_DELETE, this.assertName(name), '', undefined);
	}

	protected buildView(
		entries: [TElementId, IElement][],
	): Readonly<Record<string, TElement>> {
		return Object.fromEntries(entries.map(([id, element]) => [id, element.value as TElement]));
	}

	private assertName(
		name: string,
	): TElementId {
		if (!isElementId(name)) {
			throw new Error(`Collection '${this.contract.name}': '${name}' is not a valid property name`);
		}

		return name;
	}

}
