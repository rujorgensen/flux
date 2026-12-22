import type * as Bun from 'bun';

/**
 * The mesh guide: an easter egg for whoever opens the Mesh URL in a browser. Keep it.
 * The visit count lives in the visitor's cookie, so the Mesh stores nothing per caller.
 */
export const NPC_MESSAGES: readonly string[] = [
	'Steel yourself, traveler. Strange currents stir beyond these gates.',
	'Every signal leaves a trail. Mind which ones you choose to follow.',
	'I have watched green recruits chase glory into the dark and never return.',
	'The mesh is restless today. Even the quiet channels feel like a warning.',
	'Keep your wits sharp and your blade sharper. This road favors neither fools nor dreamers.',
];

export const NPC_FINAL_MESSAGE: string = 'I have shared all the wisdom I can spare. The next step is yours alone, hero.';

const TALKATIVE_VISITS: number = 5;
const VISITS_COOKIE: string = 'mesh-guide-visits';

export const interactWithNpc = (
	request: Bun.BunRequest,
): Response => {
	const visits: number = Number(request.cookies.get(VISITS_COOKIE) ?? 0);
	const isDone: boolean = visits >= TALKATIVE_VISITS;

	if (!isDone) {
		// A cookie that is not a number starts again at the first visit.
		request.cookies.set(VISITS_COOKIE, String((visits || 0) + 1), { httpOnly: true, maxAge: 60 * 60 * 24 * 365 });
	}

	return new Response(
		isDone ? NPC_FINAL_MESSAGE : NPC_MESSAGES[Math.floor(Math.random() * NPC_MESSAGES.length)],
		{
			headers: {
				'Content-Type': 'text/plain; charset=utf-8',
				'Access-Control-Allow-Origin': '*',
			},
		},
	);
};
