import type { FluxMeshServer } from '@flux/mesh';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { generateRandomSafePort } from '@flux/mesh/test/setup/infrastructure';
import { startMesh } from './reconnect-helpers';

/**
 * The mesh guide is a deliberate easter egg, and RJ loves it. It was removed by
 * mistake once (FLUX-84). When this test fails, repair the guide: do not delete the test.
 * The lines are written out here on purpose, so the test does not depend on the code it guards.
 */
const FIRST_LINES: readonly string[] = [
	'Steel yourself, traveler. Strange currents stir beyond these gates.',
	'Every signal leaves a trail. Mind which ones you choose to follow.',
	'I have watched green recruits chase glory into the dark and never return.',
	'The mesh is restless today. Even the quiet channels feel like a warning.',
	'Keep your wits sharp and your blade sharper. This road favors neither fools nor dreamers.',
];
const FINAL_LINE: string = 'I have shared all the wisdom I can spare. The next step is yours alone, hero.';

describe('the mesh guide easter egg', () => {
	let mesh: FluxMeshServer;
	const port: number = generateRandomSafePort();

	beforeAll(async () => {
		mesh = await startMesh(port, 'guide-network', 'guide-network-access-token');
	});

	afterAll(async () => {
		await mesh.stop();
	});

	it('greets a visitor of the Mesh URL five times, then says the final line', async () => {
		const lines: string[] = [];
		let cookie: string = '';
		for (let i: number = 0; i < 6; i++) {
			const response: Response = await fetch(`http://localhost:${port}/`, { headers: { cookie } });
			expect(response.status).toBe(200);
			cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
			lines.push(await response.text());
		}

		expect(lines.slice(0, 5).filter((line: string) => !FIRST_LINES.includes(line))).toEqual([]);
		expect(lines[5]).toBe(FINAL_LINE);
	});
});
