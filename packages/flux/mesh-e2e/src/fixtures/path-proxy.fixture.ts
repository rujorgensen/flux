/**
 * A reverse proxy as the self-hosted Caddyfile sets it up (FLUX-35): `/relay/*`
 * goes to the Media Relay without the prefix, everything else to the Mesh.
 * It sets X-Forwarded-Host, as Caddy does.
 */
// Bun's WebSocket takes headers; the DOM type does not know them.
const BunWebSocket = WebSocket as unknown as new (url: string, options: { headers: Record<string, string>; }) => WebSocket;

interface IProxiedSocket {
    readonly target: string;
    readonly host: string;
    readonly queue: (string | Uint8Array<ArrayBuffer>)[];
    upstream?: WebSocket;
}

export const startPathProxy = (
    meshPort: number,
    relayPort: number,
): Bun.Server<IProxiedSocket> => Bun.serve<IProxiedSocket>({
    port: 0,
    fetch: (request: Request, server: Bun.Server<IProxiedSocket>): Response | Promise<Response> | undefined => {
        const url: URL = new URL(request.url);
        const toRelay: boolean = url.pathname.startsWith('/relay/');
        const path: string = toRelay ? url.pathname.slice('/relay'.length) : url.pathname;
        const target: URL = new URL(`${path}${url.search}`, `http://localhost:${toRelay ? relayPort : meshPort}`);

        if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
            const upgraded: boolean = server.upgrade(request, { data: { target: target.href.replace(/^http/, 'ws'), host: url.host, queue: [] } });

            return upgraded ? undefined : new Response('Upgrade failed', { status: 400 });
        }

        const headers: Headers = new Headers(request.headers);
        headers.set('x-forwarded-host', url.host);

        return fetch(target, { method: request.method, headers, body: request.body, redirect: 'manual' });
    },
    websocket: {
        open: (ws: Bun.ServerWebSocket<IProxiedSocket>): void => {
            const upstream: WebSocket = new BunWebSocket(ws.data.target, { headers: { 'x-forwarded-host': ws.data.host } });
            upstream.binaryType = 'arraybuffer';
            ws.data.upstream = upstream;

            upstream.addEventListener('open', () => {
                for (const message of ws.data.queue.splice(0)) {
                    upstream.send(message);
                }
            });
            upstream.addEventListener('message', (event: MessageEvent<string | ArrayBuffer>) => ws.send(event.data));
            upstream.addEventListener('close', (event: CloseEvent) => ws.close(event.code >= 4000 ? event.code : 1000, event.reason));
        },
        message: (ws: Bun.ServerWebSocket<IProxiedSocket>, message: string | Uint8Array<ArrayBuffer>): void => {
            if (ws.data.upstream?.readyState === WebSocket.OPEN) {
                ws.data.upstream.send(message);
            } else {
                ws.data.queue.push(message);
            }
        },
        close: (ws: Bun.ServerWebSocket<IProxiedSocket>): void => ws.data.upstream?.close(),
    },
});
