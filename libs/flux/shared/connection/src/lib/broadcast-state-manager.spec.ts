import { describe, expect, it } from 'bun:test';
import type { TBroadcastState } from '@flux/shared/types';
import { BroadcastStateManager } from './broadcast-state-manager';
import type { FluxBroadcast } from './flux-broadcast.class';

/** The rejection message, or 'resolved' if the promise resolved. */
const rejectionOf = (
    promise: Promise<unknown>,
): Promise<string> => promise.then((): string => 'resolved', (error: Error): string => error.message);

/** A manager whose socket records every sent message. */
function setup(): { manager: BroadcastStateManager; sent: string[]; connected: { value: boolean; }; } {
    const sent: string[] = [];
    const connected: { value: boolean; } = { value: true };
    const manager: BroadcastStateManager = new BroadcastStateManager(
        () => connected.value ? (message: string): void => { sent.push(message); } : undefined,
        undefined,
    );

    return { manager, sent, connected };
}

describe('BroadcastStateManager', () => {
    describe('join', () => {
        it('sends the join and resolves with the role and state the Mesh answers', async () => {
            const { manager, sent } = setup();
            const joining: Promise<FluxBroadcast> = manager.join('farm-cam');

            expect(sent).toEqual(['b-join:farm-cam']);
            manager.onOk('b-join:farm-cam:receiver:offline');

            const broadcast: FluxBroadcast = await joining;
            expect(broadcast.name).toBe('farm-cam');
            expect(broadcast.role).toBe('receiver');
            expect(broadcast.state).toBe('offline');
        });

        it('rejects with the reason the Mesh gives', async () => {
            const { manager } = setup();
            const joining: Promise<FluxBroadcast> = manager.join('farm-cam');

            manager.onError('b-join:farm-cam:The Broadcaster seat is taken');

            expect(await rejectionOf(joining)).toContain('The Broadcaster seat is taken');
        });

        it('keeps colons in the reason', async () => {
            const { manager } = setup();
            const joining: Promise<FluxBroadcast> = manager.join('farm-cam');

            manager.onError('b-join:farm-cam:Method \'x\' failed: boom');

            expect(await rejectionOf(joining)).toContain('Method \'x\' failed: boom');
        });

        it('rejects an invalid name without sending', async () => {
            const { manager, sent } = setup();

            expect(await rejectionOf(manager.join('farm:cam'))).toContain('Invalid Broadcast name');
            expect(sent).toEqual([]);
        });

        it('rejects when not connected', async () => {
            const { manager, connected } = setup();
            connected.value = false;

            expect(await rejectionOf(manager.join('farm-cam'))).toContain('Not connected');
        });

        it('returns the same handle for a second join', async () => {
            const { manager, sent } = setup();
            const first: Promise<FluxBroadcast> = manager.join('farm-cam');
            manager.onOk('b-join:farm-cam:broadcaster:live');

            expect(await manager.join('farm-cam')).toBe(await first);
            expect(sent).toEqual(['b-join:farm-cam']);
        });

        it('sends one request for two joins at the same time', async () => {
            const { manager, sent } = setup();
            const first: Promise<FluxBroadcast> = manager.join('farm-cam');
            const second: Promise<FluxBroadcast> = manager.join('farm-cam');

            manager.onOk('b-join:farm-cam:receiver:live');

            expect(await second).toBe(await first);
            expect(sent).toEqual(['b-join:farm-cam']);
        });

        it('does not mix answers for different Broadcasts', async () => {
            const { manager } = setup();
            const a: Promise<FluxBroadcast> = manager.join('cam-a');
            const b: Promise<FluxBroadcast> = manager.join('cam-b');

            manager.onOk('b-join:cam-b:broadcaster:live');
            manager.onOk('b-join:cam-a:receiver:offline');

            expect((await a).role).toBe('receiver');
            expect((await b).role).toBe('broadcaster');
        });
    });

    describe('state', () => {
        async function joined(): Promise<{ manager: BroadcastStateManager; sent: string[]; broadcast: FluxBroadcast; states: TBroadcastState[]; }> {
            const { manager, sent } = setup();
            const joining: Promise<FluxBroadcast> = manager.join('farm-cam');
            manager.onOk('b-join:farm-cam:receiver:offline');
            const broadcast: FluxBroadcast = await joining;
            const states: TBroadcastState[] = [];
            broadcast.on('state', (state: TBroadcastState) => states.push(state));

            return { manager, sent, broadcast, states };
        }

        it('emits live and offline', async () => {
            const { manager, broadcast, states } = await joined();

            manager.onState('farm-cam:live');
            manager.onState('farm-cam:offline');

            expect(states).toEqual(['live', 'offline']);
            expect(broadcast.state).toBe('offline');
        });

        it('emits only on a change', async () => {
            const { manager, states } = await joined();

            manager.onState('farm-cam:offline');
            manager.onState('farm-cam:live');
            manager.onState('farm-cam:live');

            expect(states).toEqual(['live']);
        });

        it('ignores state for a Broadcast that is not joined', async () => {
            const { manager, states } = await joined();

            manager.onState('other-cam:live');

            expect(states).toEqual([]);
        });

        it('emits deleted once, forgets the Broadcast, and leaves it on the Mesh', async () => {
            const { manager, sent, broadcast } = await joined();
            let deleted: number = 0;
            broadcast.on('deleted', () => deleted++);

            manager.onState('farm-cam:deleted');
            manager.onState('farm-cam:deleted');
            manager.rejoin();

            expect(deleted).toBe(1);
            // The leave frees the Mesh's subscription to the Broadcast.
            expect(sent).toEqual(['b-join:farm-cam', 'b-leave:farm-cam']);
        });
    });

    describe('rejoin on a new socket', () => {
        it('joins every Broadcast again and updates the state from the answer', async () => {
            const { manager, sent } = setup();
            const joining: Promise<FluxBroadcast> = manager.join('farm-cam');
            manager.onOk('b-join:farm-cam:receiver:offline');
            const broadcast: FluxBroadcast = await joining;

            manager.rejoin();
            expect(sent).toEqual(['b-join:farm-cam', 'b-join:farm-cam']);

            manager.onOk('b-join:farm-cam:receiver:live');
            expect(broadcast.state).toBe('live');
        });

        it('drops the handle and emits removed when a rejoin is refused, so a later join asks again', async () => {
            const { manager, sent } = setup();
            const joining: Promise<FluxBroadcast> = manager.join('farm-cam');
            manager.onOk('b-join:farm-cam:broadcaster:live');
            const broadcast: FluxBroadcast = await joining;
            const removed: string[] = [];
            broadcast.on('removed', (reason: string) => removed.push(reason));

            manager.rejoin();
            manager.onError('b-join:farm-cam:Not authorized');

            expect(removed).toEqual(['Not authorized']);

            const again: Promise<FluxBroadcast> = manager.join('farm-cam');
            manager.onOk('b-join:farm-cam:broadcaster:live');
            expect(await again).not.toBe(broadcast);
            expect(sent).toEqual(['b-join:farm-cam', 'b-join:farm-cam', 'b-join:farm-cam']);
        });

        it('keeps the handle and tries again after a passing error, such as no Authority yet', async () => {
            const { manager, sent } = setup();
            const joining: Promise<FluxBroadcast> = manager.join('farm-cam');
            manager.onOk('b-join:farm-cam:receiver:live');
            const broadcast: FluxBroadcast = await joining;
            const removed: string[] = [];
            broadcast.on('removed', (reason: string) => removed.push(reason));

            manager.rejoin();
            manager.onError("b-join:farm-cam:No Authority for network 'n'");
            expect(sent).toEqual(['b-join:farm-cam', 'b-join:farm-cam']);

            await Bun.sleep(1_100);
            expect(sent).toEqual(['b-join:farm-cam', 'b-join:farm-cam', 'b-join:farm-cam']);

            manager.onOk('b-join:farm-cam:receiver:offline');
            expect(removed).toEqual([]);
            expect(broadcast.state).toBe('offline');
            expect(await manager.join('farm-cam')).toBe(broadcast);
        });

        it('emits deleted when the Broadcast was deleted while disconnected', async () => {
            const { manager } = setup();
            const joining: Promise<FluxBroadcast> = manager.join('farm-cam');
            manager.onOk('b-join:farm-cam:receiver:offline');
            const broadcast: FluxBroadcast = await joining;
            let deleted: boolean = false;
            broadcast.on('deleted', () => { deleted = true; });

            manager.rejoin();
            manager.onError('b-join:farm-cam:Broadcast not found');

            expect(deleted).toBe(true);
        });
    });

    describe('leave', () => {
        it('sends the leave, and a later join asks the Mesh again', async () => {
            const { manager, sent } = setup();
            const joining: Promise<FluxBroadcast> = manager.join('farm-cam');
            manager.onOk('b-join:farm-cam:receiver:offline');
            const broadcast: FluxBroadcast = await joining;

            const leaving: Promise<void> = broadcast.leave();
            manager.onOk('b-leave:farm-cam');
            await leaving;

            void manager.join('farm-cam');
            expect(sent).toEqual(['b-join:farm-cam', 'b-leave:farm-cam', 'b-join:farm-cam']);
        });

        it('does nothing when an old handle leaves after a newer join', async () => {
            const { manager, sent } = setup();
            const first: Promise<FluxBroadcast> = manager.join('farm-cam');
            manager.onOk('b-join:farm-cam:receiver:live');
            const old: FluxBroadcast = await first;
            manager.rejoin();
            manager.onError('b-join:farm-cam:Not authorized');
            const second: Promise<FluxBroadcast> = manager.join('farm-cam');
            manager.onOk('b-join:farm-cam:receiver:live');
            const current: FluxBroadcast = await second;

            await old.leave();
            manager.onState('farm-cam:offline');

            expect(sent).toEqual(['b-join:farm-cam', 'b-join:farm-cam', 'b-join:farm-cam']);
            expect(current.state).toBe('offline');
        });

        it('waits for a join in flight, so the Broadcast is not joined after the leave', async () => {
            const { manager, sent } = setup();
            const joining: Promise<FluxBroadcast> = manager.join('farm-cam');
            const leaving: Promise<void> = manager.leave('farm-cam');

            manager.onOk('b-join:farm-cam:receiver:live');
            await joining;
            // The leave goes out after the join settles.
            await Bun.sleep(0);
            expect(sent).toEqual(['b-join:farm-cam', 'b-leave:farm-cam']);
            manager.onOk('b-leave:farm-cam');
            await leaving;
            manager.rejoin();

            expect(sent).toEqual(['b-join:farm-cam', 'b-leave:farm-cam']);
        });

        it('uses the socket of the moment, not the one of the join', async () => {
            const sockets: string[][] = [[], []];
            let current: number = 0;
            const manager: BroadcastStateManager = new BroadcastStateManager(
                () => (message: string): void => { sockets[current]?.push(message); },
                undefined,
            );
            const joining: Promise<FluxBroadcast> = manager.join('farm-cam');
            manager.onOk('b-join:farm-cam:receiver:offline');
            const broadcast: FluxBroadcast = await joining;

            current = 1;
            void broadcast.leave();

            expect(sockets).toEqual([['b-join:farm-cam'], ['b-leave:farm-cam']]);
        });
    });

    describe('after a lost answer', () => {
        it('undoes a join that the Mesh granted after the client gave up', () => {
            const { manager, sent } = setup();

            manager.onOk('b-join:farm-cam:broadcaster:live');

            expect(sent).toEqual(['b-leave:farm-cam']);
        });

        it('does not answer an unmatched leave or create', () => {
            const { manager, sent } = setup();

            manager.onOk('b-leave:farm-cam');
            manager.onOk('b-create:farm-cam');

            expect(sent).toEqual([]);
        });

        it('rejects the pending requests on disconnect, so a retry sends again', async () => {
            const { manager, sent } = setup();
            const creating: Promise<string> = manager.request('b-create', 'farm-cam');

            manager.rejectPending();

            expect(await rejectionOf(creating)).toContain('Disconnected');

            void manager.request('b-create', 'farm-cam');
            expect(sent).toEqual(['b-create:farm-cam', 'b-create:farm-cam']);
        });
    });

    it('create and delete resolve on the Mesh answer', async () => {
        const { manager, sent } = setup();
        const creating: Promise<string> = manager.request('b-create', 'farm-cam');
        manager.onOk('b-create:farm-cam');
        await creating;

        const deleting: Promise<string> = manager.request('b-delete', 'farm-cam');
        manager.onOk('b-delete:farm-cam');
        await deleting;

        expect(sent).toEqual(['b-create:farm-cam', 'b-delete:farm-cam']);
    });
});
