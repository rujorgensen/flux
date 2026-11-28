/**
 * Drops Channel frames seen twice by `(sender Client ID, sequence)` (ADR-0005).
 * Duplicates appear when a frame travels both the machine and the mesh path
 * during a flip overlap. The two paths can interleave, so this keeps a bounded
 * window of recent sequence numbers, not a strict `last + 1` check.
 */
const WINDOW: number = 64;
const IDLE_EXPIRY_MS: number = 60_000;

interface ISenderWindow {
    highest: number;
    seen: Set<number>;
    touchedAt: number;
}

export class DuplicateFilter {
    private readonly senders: Map<string, ISenderWindow> = new Map();

    /**
     * Returns true the first time a `(sender, sequence)` pair arrives.
     */
    public accept(
        senderClientId: string,
        sequence: number,
        now: number = Date.now(),
    ): boolean {
        const window: ISenderWindow | undefined = this.senders.get(senderClientId);

        if (!window) {
            this.senders.set(senderClientId, {
                highest: sequence,
                seen: new Set([sequence]),
                touchedAt: now,
            });

            return true;
        }

        window.touchedAt = now;

        if (sequence > window.highest) {
            window.highest = sequence;
            window.seen.add(sequence);

            for (const seen of window.seen) {
                if (seen <= (window.highest - WINDOW)) {
                    window.seen.delete(seen);
                }
            }

            return true;
        }

        // Older than the window: its copy on the other path was delivered long ago.
        if ((sequence <= (window.highest - WINDOW)) || window.seen.has(sequence)) {
            return false;
        }

        window.seen.add(sequence);

        return true;
    }

    /**
     * Forgets senders that sent nothing for a while (they left or disconnected).
     */
    public sweep(
        now: number = Date.now(),
    ): void {
        for (const [senderClientId, window] of this.senders) {
            if ((now - window.touchedAt) > IDLE_EXPIRY_MS) {
                this.senders.delete(senderClientId);
            }
        }
    }
}
