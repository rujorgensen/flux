import { describe, expect, it } from 'bun:test';
import { Type } from '@sinclair/typebox';
import { type TSnapshotElement, hashElements } from '@flux/shared/types';
import { CollectionStateManager } from './collection-state-manager';
import type { FluxSynchronizedList, FluxSynchronizedObject } from './flux-synchronized-collection.class';
import { defineSynchronizedList, defineSynchronizedObject } from './synchronized-collection-contract';

const todos = defineSynchronizedList('todos', Type.String(), { hashCheckMs: 60_000, hashCheckOps: 3 });
const settings = defineSynchronizedObject('settings', Type.Number());

function setup(
): { manager: CollectionStateManager; sent: string[]; } {
	const sent: string[] = [];

	return { manager: new CollectionStateManager(() => (message: string) => sent.push(message)), sent };
}

const snapshot = (
	name: string,
	seq: number,
	elements: TSnapshotElement[],
): string => `${name}:${seq}:${hashElements(elements)}:${JSON.stringify(elements)}`;

const el = (
	id: string,
	pos: string,
	payload: string,
): TSnapshotElement => [id, pos, payload] as TSnapshotElement;

async function openList(
	elements: TSnapshotElement[] = [],
	seq: number = 0,
): Promise<{ list: FluxSynchronizedList<string>; manager: CollectionStateManager; sent: string[]; }> {
	const { manager, sent } = setup();
	const opening: Promise<FluxSynchronizedList<string>> = manager.open(todos) as Promise<FluxSynchronizedList<string>>;
	manager.onSnapshot(snapshot('todos', seq, elements));
	const list: FluxSynchronizedList<string> = await opening;
	sent.length = 0;

	return { list, manager, sent };
}

// The op the Mesh sends back for the last op this member sent, with the given sequence number.
const echo = (
	sent: string[],
	seq: number,
): string => {
	const [, name, ...rest] = sent.at(-1)!.split(':');

	return `${name}:${seq}:${rest.join(':')}`;
};

describe('CollectionStateManager', () => {
	it('opens with sc-open and resolves with the snapshot, in position order', async () => {
		const { manager, sent } = setup();
		const opening = manager.open(todos);
		expect(sent).toEqual(['sc-open:todos']);

		manager.onSnapshot(snapshot('todos', 4, [el('b', 'k', '"second"'), el('a', 'V', '"first"')]));
		const list = await opening as FluxSynchronizedList<string>;

		expect(list.items).toEqual(['first', 'second']);
		// A second call gets the same handle.
		expect(await manager.open(todos)).toBe(list);
	});

	it('shows local writes at once, in order, and confirms them when the Mesh sends them back', async () => {
		const { list, manager, sent } = await openList();
		const seen: (readonly string[])[] = [];
		list.value((items) => seen.push(items));

		list.push('one');
		const first: string = echo(sent, 1);
		list.push('two');
		const second: string = echo(sent, 2);
		list.insertAt(0, 'zero');
		const third: string = echo(sent, 3);
		expect(list.items).toEqual(['zero', 'one', 'two']);

		manager.onOp(first);
		manager.onOp(second);
		manager.onOp(third);

		expect(list.items).toEqual(['zero', 'one', 'two']);
		expect(seen.at(-1)).toEqual(['zero', 'one', 'two']);

		// Confirmed writes left `pending`: a delete by another member removes the element for good.
		const oneId: string = first.split(':')[3]!;
		manager.onOp(`todos:4:d:${oneId}::`);
		expect(list.items).toEqual(['zero', 'two']);
	});

	it('applies ops in sequence order, and keeps ops that arrive before the snapshot', async () => {
		const { manager } = setup();
		const opening = manager.open(todos);
		manager.onOp('todos:3:i:c:k:"c"');
		manager.onSnapshot(snapshot('todos', 1, [el('a', 'V', '"a"')]));
		const list = await opening as FluxSynchronizedList<string>;

		// seq 3 waits for seq 2.
		expect(list.items).toEqual(['a']);
		manager.onOp('todos:2:i:b:W:"b"');
		expect(list.items).toEqual(['a', 'b', 'c']);
	});

	it('reads the snapshot again when a gap stays open', async () => {
		const { manager, sent } = await openList();

		manager.onOp('todos:2:i:b:W:"b"');
		await Bun.sleep(1_100);

		expect(sent).toEqual(['sc-read:todos']);
	});

	it('checks the hash after hashCheckOps ops, and reads the snapshot again on a mismatch', async () => {
		const { manager, sent } = await openList();

		manager.onOp('todos:1:i:a:V:"a"');
		manager.onOp('todos:2:i:b:W:"b"');
		manager.onOp('todos:3:i:c:X:"c"');
		expect(sent).toEqual(['sc-hash:todos']);

		manager.onHash(`todos:3:${hashElements([el('a', 'V', '"a"'), el('b', 'W', '"b"'), el('c', 'X', '"c"')])}`);
		expect(sent).toEqual(['sc-hash:todos']);

		manager.onHash('todos:3:deadbeef');
		expect(sent).toEqual(['sc-hash:todos', 'sc-read:todos']);
	});

	it('drops a refused write and reports it', async () => {
		const { list, manager, sent } = await openList();
		const errors: string[] = [];
		list.onError((error) => errors.push(error.message));

		list.push('big');
		manager.onError(`sc-op:todos:quota-exceeded:${sent.at(-1)!.split(':')[3]}`);

		expect(list.items).toEqual([]);
		expect(errors).toEqual(['quota-exceeded']);
	});

	it('drops a local update of an element another member deleted first', async () => {
		const { list, manager } = await openList([el('a', 'V', '"a"')], 1);

		list.updateAt(0, 'changed');
		expect(list.items).toEqual(['changed']);
		manager.onOp('todos:2:d:a::');

		expect(list.items).toEqual([]);
	});

	it('updates and removes by index', async () => {
		const { list, manager, sent } = await openList([el('a', 'V', '"a"'), el('b', 'W', '"b"')], 1);

		list.updateAt(1, 'B');
		expect(sent.at(-1)).toBe('sc-op:todos:u:b::"B"');
		manager.onOp(echo(sent, 2));
		list.removeAt(0);
		expect(sent.at(-1)).toBe('sc-op:todos:d:a::');

		expect(list.items).toEqual(['B']);
		expect(() => list.removeAt(5)).toThrow(RangeError);
		expect(() => list.push(3 as unknown as string)).toThrow('does not match the schema');
	});

	it('rejects a refused open, and reports a refused reopen and opens again on the next call', async () => {
		const { manager, sent } = setup();
		const refused = manager.open(todos).then(() => 'resolved', (error: Error) => error.message);
		manager.onError('sc-err:sc-open:todos:not-authorized'.slice('sc-err:'.length));
		expect(await refused).toBe('not-authorized');

		const opening = manager.open(todos);
		manager.onSnapshot(snapshot('todos', 0, []));
		const list = await opening;
		const errors: string[] = [];
		list.onError((error) => errors.push(error.message));

		sent.length = 0;
		manager.rejoin();
		expect(sent).toEqual(['sc-open:todos']);
		manager.onError('sc-open:todos:not-authorized');
		expect(errors).toEqual(['not-authorized']);

		sent.length = 0;
		void manager.open(todos).catch(() => undefined);
		expect(sent).toEqual(['sc-open:todos']);
	});

	it('sets and deletes the properties of a Synchronized Object', async () => {
		const { manager, sent } = setup();
		const opening = manager.open(settings);
		manager.onSnapshot(snapshot('settings', 0, [el('volume', '', '7')]));
		const object = await opening as FluxSynchronizedObject<number>;

		object.set('speed', 2);
		expect(sent.at(-1)).toBe('sc-op:settings:i:speed::2');
		object.delete('volume');

		expect(object.properties).toEqual({ speed: 2 });
		expect(() => object.set('bad name', 1)).toThrow('not a valid property name');
	});

	it('drops the local writes a re-read snapshot covers, even when another member changed the element since', async () => {
		const { list, manager, sent } = await openList([el('a', 'V', '"a"')], 1);

		list.updateAt(0, 'mine');
		// A gap: seq 2 (this write) never arrives, seq 3 (another member's update) does.
		manager.onOp('todos:3:u:a::"theirs"');
		await Bun.sleep(1_100);
		expect(sent.at(-1)).toBe('sc-read:todos');

		manager.onSnapshot(snapshot('todos', 3, [el('a', 'V', '"theirs"')]));
		expect(list.items).toEqual(['theirs']);
		manager.onOp('todos:4:u:a::"later"');
		expect(list.items).toEqual(['later']);
	});

	it('drops the refused write by its element id, not by order', async () => {
		const { list, manager, sent } = await openList();

		list.push('accepted');
		const accepted: string = echo(sent, 1);
		list.push('refused');
		manager.onError(`sc-op:todos:value-too-large:${sent.at(-1)!.split(':')[3]}`);
		expect(list.items).toEqual(['accepted']);
		manager.onOp(accepted);
		expect(list.items).toEqual(['accepted']);
	});

	it('refuses a write while offline instead of losing it at the reconnect', async () => {
		let online: boolean = true;
		const manager = new CollectionStateManager(() => (online ? (): void => undefined : undefined));
		const opening = manager.open(todos);
		manager.onSnapshot(snapshot('todos', 0, []));
		const list = await opening as FluxSynchronizedList<string>;

		online = false;
		expect(() => list.push('lost')).toThrow('not connected');
		expect(list.items).toEqual([]);
	});

	it('fails an open with the Mesh reason, also for a snapshot too large to send', async () => {
		const { manager } = setup();
		const opening = manager.open(todos).then(() => 'resolved', (error: Error) => error.message);
		manager.onError('sc-read:todos:snapshot-too-large');

		expect(await opening).toBe('snapshot-too-large');
	});

	it('refuses to open one name as a list and an object at once', async () => {
		const { manager } = setup();
		const asList = manager.open(todos).catch(() => undefined);
		const asObject = defineSynchronizedObject('todos', Type.String());

		expect(await manager.open(asObject).then(() => 'resolved', (error: Error) => error.message)).toContain('already opening as a list');
		// Finish the list open, so no timer fires after this test.
		manager.onSnapshot(snapshot('todos', 0, []));
		await asList;
	});

	it('takes no writes on a handle whose reopen the Authority refused', async () => {
		const { list, manager } = await openList();
		list.onError(() => undefined);

		manager.rejoin();
		manager.onError('sc-open:todos:not-authorized');

		expect(() => list.push('x')).toThrow('closed');
	});

	it('inserts next to twins, not at the end of the list', async () => {
		const { list } = await openList([el('a', 'V', '"a"'), el('b', 'V', '"b"'), el('c', 'X', '"c"')], 1);

		// Between two elements with one position there is no position: it goes right after them.
		list.insertAt(1, 'new');

		expect(list.items).toEqual(['a', 'b', 'new', 'c']);
	});

	it('loads a snapshot that comes in pages only after the last page', async () => {
		const { manager } = setup();
		const opening = manager.open(todos);
		const elements: TSnapshotElement[] = [el('a', 'A', '"a"'), el('b', 'B', '"b"')];
		const hash: string = hashElements(elements);

		manager.onSnapshot(`todos:2:${hash}:+:${JSON.stringify(elements.slice(0, 1))}`);
		manager.onSnapshot(`todos:2:${hash}:${JSON.stringify(elements.slice(1))}`);
		const list = await opening as FluxSynchronizedList<string>;

		expect(list.items).toEqual(['a', 'b']);
	});

	it('drops the pages of a snapshot that stopped half way', async () => {
		const { list, manager } = await openList();
		const elements: TSnapshotElement[] = [el('a', 'A', '"a"')];
		list.onError(() => undefined);

		manager.onSnapshot(`todos:2:x:+:${JSON.stringify([el('stale', 'S', '"stale"')])}`);
		manager.onError('sc-read:todos:snapshot-too-large');
		manager.onSnapshot(`todos:3:${hashElements(elements)}:${JSON.stringify(elements)}`);

		expect(list.items).toEqual(['a']);
	});

	it('fails an open whose snapshot cannot be read, instead of waiting', async () => {
		const { manager } = setup();
		const opening = manager.open(todos).then(() => 'resolved', (error: Error) => error.message);

		manager.onSnapshot('todos:0:h:not json');

		expect(await opening).toContain('could not be read');
	});

	it('throws value-too-large before it sends an element above 1 MB', async () => {
		const { list, sent } = await openList();
		const before: number = sent.length;

		expect(() => list.push('x'.repeat(1024 * 1024))).toThrow('value-too-large');
		expect(sent.length).toBe(before);
	});

	it('refuses a bad collection name when the contract is defined', () => {
		expect(() => defineSynchronizedList('my_todos', Type.String())).toThrow();
	});

	it('closes with sc-close and forgets the handle', async () => {
		const { list, manager, sent } = await openList();

		list.close();
		manager.onOp('todos:1:i:a:V:"a"');

		expect(sent).toEqual(['sc-close:todos']);
		expect(list.items).toEqual([]);
	});
});
