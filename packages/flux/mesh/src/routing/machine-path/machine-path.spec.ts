import {
    describe,
    expect,
    it,
    afterEach,
} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TProcessAddress } from '@flux/shared/types';
import {
    FrameDecoder,
    decodeFrame,
    encodeChannelFrame,
    encodeDirectFrame,
    encodeFrame,
} from './frame.utils';
import { MACHINE_PATH_OVERLAP_MS, MachinePath } from './machine-path.class';
import { DuplicateFilter } from '../channel-delivery/duplicate-filter.class';

const waitFor = async (
    predicate: () => boolean,
    timeoutMs: number,
): Promise<void> => {
    const startedAt: number = Date.now();

    while (!predicate()) {
        if ((Date.now() - startedAt) > timeoutMs) {
            throw new Error('Timed out');
        }

        await Bun.sleep(10);
    }
};

describe('machine path frames', () => {
    it('reassembles frames split and merged across reads', () => {
        const decoder: FrameDecoder = new FrameDecoder();
        const bytes: Buffer = Buffer.concat([encodeFrame('first'), encodeFrame('sécond\nline'), encodeFrame('')]);

        expect(decoder.push(bytes.subarray(0, 3))).toEqual([]);
        expect(decoder.push(bytes.subarray(3, 12))).toEqual(['first']);
        expect(decoder.push(bytes.subarray(12))).toEqual(['sécond\nline', '']);
    });

    it('round-trips channel and direct frames, newlines in the message included', () => {
        expect(decodeFrame(encodeChannelFrame({
            topic: 'networks/n/channels/c',
            senderClientId: 'abc',
            sequence: 7,
            message: 'nc-on-pub:abc:c:a\nb',
        }))).toEqual({
            kind: 'C',
            channel: {
                topic: 'networks/n/channels/c',
                senderClientId: 'abc',
                sequence: 7,
                message: 'nc-on-pub:abc:c:a\nb',
            },
        });

        expect(decodeFrame(encodeDirectFrame('m/1/abc', 'x\ny'))).toEqual({ kind: 'D', address: 'm/1/abc', message: 'x\ny' });
        expect(decodeFrame('junk')).toBeUndefined();
    });
});

describe('DuplicateFilter', () => {
    it('accepts each (sender, sequence) once, out of order within the window', () => {
        const filter: DuplicateFilter = new DuplicateFilter();

        expect(filter.accept('a', 1, 0)).toBeTrue();
        expect(filter.accept('a', 3, 0)).toBeTrue();
        expect(filter.accept('a', 2, 0)).toBeTrue();
        expect(filter.accept('a', 3, 0)).toBeFalse();
        expect(filter.accept('a', 2, 0)).toBeFalse();
        expect(filter.accept('b', 2, 0)).toBeTrue();
    });

    it('drops sequences older than the window and forgets idle senders', () => {
        const filter: DuplicateFilter = new DuplicateFilter();

        filter.accept('a', 100, 0);
        expect(filter.accept('a', 30, 0)).toBeFalse();

        filter.sweep(60_001);
        expect(filter.accept('a', 30, 60_001)).toBeTrue();
    });
});

describe('MachinePath', () => {
    const peers: MachinePath[] = [];
    let socketDir: string;

    const createPeer = (
        address: TProcessAddress,
        received: string[],
        dir: string | undefined,
    ): MachinePath => {
        const peer: MachinePath = new MachinePath(dir, address, (frame: string) => received.push(frame));
        peers.push(peer);

        return peer;
    };

    afterEach(() => {
        for (const peer of peers.splice(0)) {
            peer.stop();
        }

        fs.rmSync(socketDir, { recursive: true, force: true });
    });

    it('falls back while the link opens, then delivers in order over the socket', async () => {
        socketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flux-machine-path-'));
        const receivedByB: string[] = [];
        const a: MachinePath = createPeer('m/1' as TProcessAddress, [], socketDir);
        createPeer('m/2' as TProcessAddress, receivedByB, socketDir);

        // The first send only opens the link; the caller must use Redis for it.
        expect(a.send('m/2' as TProcessAddress, 'opening')).toBeFalse();
        await waitFor(() => a.send('m/2' as TProcessAddress, 'one'), 1_000);
        expect(a.isSettled('m/2' as TProcessAddress)).toBeFalse();

        const large: string = 'x'.repeat(2 * 1024 * 1024);
        expect(a.send('m/2' as TProcessAddress, large)).toBeTrue();
        expect(a.send('m/2' as TProcessAddress, 'two')).toBeTrue();

        await waitFor(() => receivedByB.length === 3, 2_000);
        expect(receivedByB[0]).toBe('one');
        expect(receivedByB[1]).toBe(large);
        expect(receivedByB[2]).toBe('two');

        await Bun.sleep(MACHINE_PATH_OVERLAP_MS);
        expect(a.isSettled('m/2' as TProcessAddress)).toBeTrue();
    });

    it('reports a missing or stopped peer as unavailable', async () => {
        socketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flux-machine-path-'));
        const a: MachinePath = createPeer('m/1' as TProcessAddress, [], socketDir);
        const b: MachinePath = createPeer('m/2' as TProcessAddress, [], socketDir);

        expect(a.send('m/3' as TProcessAddress, 'nobody')).toBeFalse();

        a.send('m/2' as TProcessAddress, 'opening');
        await waitFor(() => a.send('m/2' as TProcessAddress, 'up'), 1_000);

        b.stop();
        await waitFor(() => !a.send('m/2' as TProcessAddress, 'down'), 1_000);
        expect(a.isSettled('m/2' as TProcessAddress)).toBeFalse();
    });

    it('is disabled without a socket directory', () => {
        socketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flux-machine-path-'));
        const a: MachinePath = createPeer('m/1' as TProcessAddress, [], undefined);

        expect(a.enabled).toBeFalse();
        expect(a.send('m/2' as TProcessAddress, 'x')).toBeFalse();
    });
});
