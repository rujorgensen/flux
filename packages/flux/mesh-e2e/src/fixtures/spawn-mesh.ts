import type { Subprocess } from 'bun';
import * as path from 'node:path';

/**
 * Starts one mesh Process as a child process and resolves once it serves.
 * An empty socket directory turns the machine path off.
 */
export const spawnMesh = async (
    port: number,
    socketDir: string | undefined,
): Promise<Subprocess> => {
    const child: Subprocess<'ignore', 'pipe', 'inherit'> = Bun.spawn(
        ['bun', path.join(import.meta.dir, 'mesh-process.fixture.ts')],
        {
            env: {
                ...process.env,
                FLUX_TEST_MESH_PORT: String(port),
                FLUX_MACHINE_SOCKET_DIR: socketDir ?? '',
            },
            stdout: 'pipe',
            stderr: 'inherit',
        },
    );

    const reader = child.stdout.getReader();
    const decoder: TextDecoder = new TextDecoder();
    let output: string = '';

    while (!output.includes('ready')) {
        const { value, done } = await reader.read();

        if (done) {
            throw new Error(`Mesh on port ${port} exited before it was ready`);
        }

        output += decoder.decode(value);
    }

    reader.releaseLock();
    // Keep draining stdout so the child never blocks on a full pipe.
    void child.stdout.pipeTo(new WritableStream());

    return child;
};
