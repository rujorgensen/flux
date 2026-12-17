/**
 * The congestion guard on the Relay path (FLUX-77): a Broadcaster never queues
 * Frames without limit. On a slow uplink the video Tracks drop to their next
 * keyframe — the main Track first — and a dropped Frame is not encrypted.
 */
import { describe, expect, it } from 'bun:test';
import {
	decodeFrame,
	FrameChunker,
	FrameReassembler,
	type IFrame,
} from '@flux/shared/media';
import { isBroadcastName, type TBroadcastName } from '@flux/shared/types';
import {
	FluxBroadcast,
	type IBroadcastLink,
	type IMediaFrame,
} from './flux-broadcast.class';
import { FrameCipher } from './frame-cipher';

// Above the internal limit of the Relay path: the socket looks congested.
const CONGESTED: number = 2 * 1024 * 1024;

type TSealedHeader = Parameters<FrameCipher['encrypt']>[0];

/** Counts what was encrypted, so a dropped Frame is visible. */
class CountingCipher extends FrameCipher {

	public readonly encryptedTimestamps: number[] = [];

	public constructor(
	) {
		super('spec-secret', 'cam');
	}

	public override async encrypt(
		header: TSealedHeader,
		payload: Uint8Array,
	): Promise<Uint8Array> {
		this.encryptedTimestamps.push(header.timestamp);

		return super.encrypt(header, payload);
	}

}

const broadcastName = (
	name: string,
): TBroadcastName => {
	if (!isBroadcastName(name)) {
		throw new Error(`Not a Broadcast name: ${name}`);
	}

	return name;
};

const frame = (
	track: IMediaFrame['track'],
	keyframe: boolean,
	timestamp: number,
): IMediaFrame => ({ track, keyframe, timestamp, data: new Uint8Array([timestamp % 256, 7, 7, 7]) });

// `sendFrame` chains the sends: wait for the chain before an assertion.
const flush = async (
	broadcast: FluxBroadcast,
): Promise<void> => {
	const sendChain: unknown = Reflect.get(broadcast, 'sendChain');

	if (!(sendChain instanceof Promise)) {
		throw new Error('The Broadcast has no send chain');
	}

	await sendChain;
};

type TRelaySocketStub = {
	readyState: number;
	bufferedAmount: number;
	readonly sent: (string | Uint8Array)[];
	send: (bytes: string | Uint8Array) => void;
};

interface ISetup {
	broadcast: FluxBroadcast;
	socket: TRelaySocketStub;
	cipher: CountingCipher | undefined;
	sent: () => IFrame[];
}

const setup = (
	withCipher: boolean = false,
): ISetup => {
	const cipher: CountingCipher | undefined = withCipher ? new CountingCipher() : undefined;
	const link: IBroadcastLink = {
		leave: async () => {},
		refreshAccess: async () => undefined,
		cipher,
	};
	const broadcast: FluxBroadcast = new FluxBroadcast(broadcastName('cam'), 'broadcaster', 'offline', link);
	const socket: TRelaySocketStub = {
		readyState: WebSocket.OPEN,
		bufferedAmount: 0,
		sent: [],
		send: (bytes: string | Uint8Array): void => {
			socket.sent.push(bytes);
		},
	};

	Reflect.set(broadcast, 'relaySocket', socket);

	return {
		broadcast,
		socket,
		cipher,
		sent: (): IFrame[] =>
			socket.sent
				.filter((bytes: string | Uint8Array): bytes is Uint8Array => bytes instanceof Uint8Array)
				.map((bytes: Uint8Array): IFrame => decodeFrame(bytes)),
	};
};

describe('FluxBroadcast Relay congestion (FLUX-77)', () => {
	it('drops the main Track on a congested socket, and continues at its next keyframe', async () => {
		const { broadcast, socket, sent } = setup();
		broadcast.setTracks({ main: 'avc1.42001e', sub: 'avc1.4d401f' });

		broadcast.sendFrame(frame('main', true, 1));
		await flush(broadcast);
		expect(sent().map((f: IFrame): number => f.timestamp)).toEqual([1]);

		socket.bufferedAmount = CONGESTED;
		broadcast.sendFrame(frame('main', false, 2));
		broadcast.sendFrame(frame('main', true, 3));
		await flush(broadcast);
		// The Frame between the keyframes is dropped; the keyframe goes out.
		expect(sent().map((f: IFrame): number => f.timestamp)).toEqual([1, 3]);
	});

	it('keeps the sub Track as long as possible, and audio always', async () => {
		const { broadcast, socket, sent } = setup();
		broadcast.setTracks({ main: 'avc1.42001e', sub: 'avc1.4d401f' });
		socket.bufferedAmount = CONGESTED;

		broadcast.sendFrame(frame('main', false, 1));
		broadcast.sendFrame(frame('sub', false, 2));
		broadcast.sendFrame(frame('audio', true, 3));
		broadcast.sendFrame(frame('sub', true, 4));
		await flush(broadcast);
		// Audio always flows; the sub Track drops only behind the main, and its keyframe goes out.
		expect(sent().map((f: IFrame): number => f.timestamp)).toEqual([3, 4]);
	});

	it('continues a dropped Track only at its next keyframe, never inside a group of pictures', async () => {
		const { broadcast, socket, sent } = setup();
		broadcast.setTracks({ main: 'avc1.42001e' });
		socket.bufferedAmount = CONGESTED;

		broadcast.sendFrame(frame('main', false, 1));
		await flush(broadcast);
		expect(sent()).toEqual([]);

		// The congestion is over: the gate still holds, a decoder cannot start mid-picture.
		socket.bufferedAmount = 0;
		broadcast.sendFrame(frame('main', false, 2));
		broadcast.sendFrame(frame('main', true, 3));
		broadcast.sendFrame(frame('main', false, 4));
		await flush(broadcast);
		expect(sent().map((f: IFrame): number => f.timestamp)).toEqual([3, 4]);
	});

	it('does not encrypt a dropped Frame', async () => {
		const { broadcast, socket, cipher, sent } = setup(true);
		broadcast.setTracks({ main: 'avc1.42001e' });
		socket.bufferedAmount = CONGESTED;

		broadcast.sendFrame(frame('main', false, 1));
		broadcast.sendFrame(frame('main', true, 2));
		await flush(broadcast);
		expect(cipher?.encryptedTimestamps).toEqual([2]);
		expect(sent().map((f: IFrame): number => f.timestamp)).toEqual([2]);
	});

	it('guards the WebRTC data channel the same way', async () => {
		const { broadcast } = setup();
		broadcast.setTracks({ main: 'avc1.42001e' });

		const chunks: Uint8Array[] = [];
		const channel: { bufferedAmount: number; send: (chunk: Uint8Array) => void; } = {
			bufferedAmount: CONGESTED,
			send: (chunk: Uint8Array): void => {
				chunks.push(chunk);
			},
		};

		Reflect.set(broadcast, 'rtc', { pc: { close: (): void => {} }, chunker: new FrameChunker(), channel });

		broadcast.sendFrame(frame('main', false, 1));
		await flush(broadcast);
		expect(chunks).toEqual([]);

		channel.bufferedAmount = 0;
		broadcast.sendFrame(frame('main', true, 2));
		await flush(broadcast);

		const reassembler: FrameReassembler = new FrameReassembler();
		const frames: IFrame[] = chunks
			.map((chunk: Uint8Array): Uint8Array | undefined => reassembler.push(chunk))
			.filter((bytes: Uint8Array | undefined): bytes is Uint8Array => !!bytes)
			.map((bytes: Uint8Array): IFrame => decodeFrame(bytes));

		expect(frames.map((f: IFrame): number => f.timestamp)).toEqual([2]);
	});
});
