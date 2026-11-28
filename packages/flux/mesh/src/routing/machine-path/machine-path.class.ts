/**
 * The `machine` Delivery Path (ADR-0005): direct Unix-socket links between the
 * Processes of one Machine. Each Process listens on its own socket and opens
 * outgoing links on demand. A link that is not up returns `false` from `send`,
 * and the caller uses the Redis path for that frame.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TProcessAddress } from '@flux/shared/types';
import { PicoLogger } from '@utils/pico-logger';
import { FrameDecoder, encodeFrame } from './frame.utils';

// A new link carries frames together with the Redis path for this long (flip overlap).
export const MACHINE_PATH_OVERLAP_MS: number = 1_000;
const RETRY_AFTER_FAILURE_MS: number = 5_000;
const MAX_PENDING_BYTES: number = 16 * 1024 * 1024;

// One directory per user: mesh Processes of the same user on one host find each other.
export const DEFAULT_MACHINE_SOCKET_DIR: string = path.join(os.tmpdir(), `flux-mesh-${process.getuid?.() ?? 'user'}`);

interface ILink {
    socket?: Bun.Socket<undefined>;
    connecting: boolean;
    connectedAt: number;
    failedAt: number;
    pending: Buffer[];
    pendingBytes: number;
}

export class MachinePath {
    private readonly links: Map<TProcessAddress, ILink> = new Map();
    private listener?: Bun.UnixSocketListener<FrameDecoder>;

    /**
     * @param socketDir - The directory that holds the sockets. An empty string turns the machine path off.
     */
    constructor(
        private readonly socketDir: string,
        private readonly processAddress: TProcessAddress,
        private readonly onFrame: (frame: string) => void,
    ) {
        if (this.socketDir) {
            this.listen(this.socketDir);
        }
    }

    public get enabled(): boolean {
        return this.listener !== undefined;
    }

    /**
     * Writes a frame to the peer. Returns `false` when no link is up; the caller
     * must then use the Redis path. A missing link is opened in the background.
     */
    public send(
        peer: TProcessAddress,
        frame: string,
    ): boolean {
        if (!this.enabled) {
            return false;
        }

        const link: ILink = this.readLink(peer);

        if (!link.socket) {
            this.connect(peer, link);

            return false;
        }

        const bytes: Buffer = encodeFrame(frame);

        if (link.pending.length > 0) {
            return this.queue(peer, link, bytes);
        }

        const written: number = link.socket.write(bytes);

        if (written < 0) {
            this.drop(peer, link);

            return false;
        }

        if (written < bytes.length) {
            return this.queue(peer, link, bytes.subarray(written));
        }

        return true;
    }

    /**
     * True when the link to the peer is up and older than the overlap window,
     * so its frames no longer need a Redis copy.
     */
    public isSettled(
        peer: TProcessAddress,
    ): boolean {
        const link: ILink | undefined = this.links.get(peer);

        return (link?.socket !== undefined) && ((Date.now() - link.connectedAt) >= MACHINE_PATH_OVERLAP_MS);
    }

    public stop(
    ): void {
        for (const link of this.links.values()) {
            link.socket?.end();
        }

        this.links.clear();

        if (this.listener) {
            this.listener.stop(true);
            this.listener = undefined;
            fs.rmSync(this.socketPath(this.processAddress), { force: true });
        }
    }

    // ****************************************************************************
    // *** Internal Helpers
    // ****************************************************************************

    private listen(
        socketDir: string,
    ): void {
        const socketPath: string = this.socketPath(this.processAddress);

        try {
            // Frames on these sockets are trusted like the mesh itself (ADR-0004): keep the directory private.
            fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });

            if (socketDir === DEFAULT_MACHINE_SOCKET_DIR) {
                // Anyone can create this path in the shared temp directory first. Refuse one we do not own alone.
                const stat: fs.Stats = fs.lstatSync(socketDir);

                if (!stat.isDirectory() || (stat.uid !== process.getuid?.()) || ((stat.mode & 0o077) !== 0)) {
                    throw new Error('the directory is not private to this user');
                }
            }

            // A socket file left by a dead Process with the same address blocks the bind.
            fs.rmSync(socketPath, { force: true });

            this.listener = Bun.listen<FrameDecoder>({
                unix: socketPath,
                socket: {
                    open: (socket) => {
                        socket.data = new FrameDecoder();
                    },
                    data: (socket, data: Buffer) => {
                        for (const frame of socket.data.push(data)) {
                            this.onFrame(frame);
                        }
                    },
                    error: (_socket, error: Error) => {
                        PicoLogger.warn(`Machine path inbound link error: ${error.message}`, 'machine-path');
                    },
                },
            });

            PicoLogger.log(`🔌 Machine path listening on '${socketPath}'`, 'machine-path');
        } catch (error) {
            // The machine path is an upgrade, never a requirement: all same-Machine traffic rides Redis.
            PicoLogger.warn(`Machine path disabled, cannot listen on '${socketPath}': ${error instanceof Error ? error.message : String(error)}`, 'machine-path');
        }
    }

    private connect(
        peer: TProcessAddress,
        link: ILink,
    ): void {
        if (link.connecting || ((Date.now() - link.failedAt) < RETRY_AFTER_FAILURE_MS)) {
            return;
        }

        link.connecting = true;

        Bun.connect({
            unix: this.socketPath(peer),
            socket: {
                data: () => undefined, // Outgoing links only send
                drain: () => this.flush(peer, link),
                close: () => this.drop(peer, link),
                error: () => this.drop(peer, link),
            },
        })
            .then((socket: Bun.Socket<undefined>) => {
                link.connecting = false;
                link.socket = socket;
                link.connectedAt = Date.now();
                PicoLogger.log(`🔌 Machine path link up to '${peer}'`, 'machine-path');
            })
            .catch(() => {
                // ponytail: a crashed peer stays in membership caches and is retried every
                // RETRY_AFTER_FAILURE_MS; drop it on a process-registry event if that gets noisy.
                link.connecting = false;
                link.failedAt = Date.now();
            });
    }

    private queue(
        peer: TProcessAddress,
        link: ILink,
        bytes: Buffer,
    ): boolean {
        if ((link.pendingBytes + bytes.length) > MAX_PENDING_BYTES) {
            PicoLogger.warn(`Machine path link to '${peer}' is backed up, using Redis`, 'machine-path');
            this.drop(peer, link);

            return false;
        }

        link.pending.push(bytes);
        link.pendingBytes += bytes.length;

        return true;
    }

    private flush(
        peer: TProcessAddress,
        link: ILink,
    ): void {
        while (link.socket && (link.pending.length > 0)) {
            const bytes: Buffer = link.pending[0];
            const written: number = link.socket.write(bytes);

            if (written < 0) {
                this.drop(peer, link);

                return;
            }

            link.pendingBytes -= written;

            if (written < bytes.length) {
                link.pending[0] = bytes.subarray(written);

                return;
            }

            link.pending.shift();
        }
    }

    private drop(
        peer: TProcessAddress,
        link: ILink,
    ): void {
        // ponytail: frames still queued on a dead link are lost (at-most-once, ADR-0001).
        if (link.socket) {
            PicoLogger.log(`🔌 Machine path link down to '${peer}'`, 'machine-path');
        }

        link.socket?.end();
        link.socket = undefined;
        link.failedAt = Date.now();
        link.pending = [];
        link.pendingBytes = 0;
    }

    private readLink(
        peer: TProcessAddress,
    ): ILink {
        let link: ILink | undefined = this.links.get(peer);

        if (!link) {
            link = {
                connecting: false,
                connectedAt: 0,
                failedAt: 0,
                pending: [],
                pendingBytes: 0,
            };
            this.links.set(peer, link);
        }

        return link;
    }

    private socketPath(
        processAddress: TProcessAddress,
    ): string {
        return path.join(this.socketDir, `${processAddress.replaceAll('/', '-')}.sock`);
    }
}
