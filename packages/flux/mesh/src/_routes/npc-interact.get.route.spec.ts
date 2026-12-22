import { afterAll, describe, expect, it } from 'bun:test';
import { interactWithNpc, NPC_FINAL_MESSAGE, NPC_MESSAGES } from './npc-interact.get.route';

describe('the mesh guide', () => {
	const server: Bun.Server<undefined> = Bun.serve({ port: 0, routes: { '/*': { GET: interactWithNpc } } });

	afterAll(() => server.stop(true));

	const visit = async (
		cookie: string,
	): Promise<{ message: string; cookie: string; }> => {
		const response: Response = await fetch(server.url, { headers: { cookie } });

		return {
			message: await response.text(),
			cookie: response.headers.get('set-cookie')?.split(';')[0] ?? cookie,
		};
	};

	it('talks for five visits, then always says the final line', async () => {
		const messages: string[] = [];
		let cookie: string = '';
		for (let i: number = 0; i < 7; i++) {
			const answer: { message: string; cookie: string; } = await visit(cookie);
			messages.push(answer.message);
			cookie = answer.cookie;
		}

		expect(messages.slice(0, 5).every((message: string) => NPC_MESSAGES.includes(message))).toBe(true);
		expect(messages.slice(5)).toEqual([NPC_FINAL_MESSAGE, NPC_FINAL_MESSAGE]);
	});

	it('starts again when the cookie is not a number', async () => {
		const answer: { message: string; cookie: string; } = await visit('mesh-guide-visits=dragon');

		expect(NPC_MESSAGES).toContain(answer.message);
		expect(answer.cookie).toBe('mesh-guide-visits=1');
	});
});
