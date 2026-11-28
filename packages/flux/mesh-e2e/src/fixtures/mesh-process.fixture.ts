/**
 * Runs one mesh Process for multi-Process specs. Spawned as a child process so
 * each mesh gets its own Process address (pid). Prints `ready` once it serves.
 */
import { FluxMeshServer } from '@flux/mesh';

const fluxMeshServer: FluxMeshServer = new FluxMeshServer(Number(process.env['FLUX_TEST_MESH_PORT']));

fluxMeshServer.onReady(() => {
    console.log('ready');
});

process.on('SIGTERM', () => {
    void fluxMeshServer.stop().finally(() => process.exit(0));
});
