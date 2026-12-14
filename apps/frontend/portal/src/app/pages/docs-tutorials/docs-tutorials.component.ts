import {
    ChangeDetectionStrategy,
    Component,
    signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { SyntaxHighlightPipe } from '$lib/app/_pipes/syntax-highlight.pipe';

@Component({
    selector: 'app-docs-tutorials',
    imports: [
        // * Modules
        CommonModule,
        RouterLink,
        // * Pipes
        SyntaxHighlightPipe,
    ],
    templateUrl: './docs-tutorials.component.html',
    styleUrls: ['./docs-tutorials.component.css'],
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DocsTutorialsPageComponent {
    protected readonly copiedSnippet = signal<string | null>(null);

    protected readonly chatMeshSnippet = `import { FluxMeshServer } from '@persistica/flux-mesh';

const server = new FluxMeshServer();

server.onReady(() => {
    console.log('🚀 Chat mesh server is live');
});`;

    protected readonly chatAuthoritySnippet = `import { FluxAuthority } from '@persistica/flux-authority';
import jwt from 'jsonwebtoken';

const JWT_SECRET = process.env.JWT_SECRET!;
const NETWORK_ID = process.env.NETWORK_ID!;
const AUTHORIZATION_KEY = process.env.AUTHORIZATION_KEY!;

const authority = new FluxAuthority(NETWORK_ID);

await authority.registerAuthority({
    networkAccessToken: AUTHORIZATION_KEY,

    // Step 1: Verify the agent's credentials and return an identity token
    authorizeAgentConnection: async (auth: unknown) => {
        const { username, password } = auth as { username: string; password: string };

        const user = await db.users.findOne({ username });
        if (!user || !verifyPassword(password, user.passwordHash)) {
            throw new Error('Invalid credentials');
        }

        return jwt.sign({ userId: user.id, username }, JWT_SECRET, {
            expiresIn: '1h',
        });
    },

    // Step 2: Decide which channels this agent can join
    authorizeChannelAccess: async (channelTopic: string, identity: string) => {
        const payload = jwt.verify(identity, JWT_SECRET) as { userId: string };

        // Only let users join channels they are members of
        const isMember = await db.channelMembers.exists({
            channelTopic,
            userId: payload.userId,
        });

        return isMember;
    },
});

console.log('✅ Chat authority ready');`;

    protected readonly chatAgentSnippet = `import { FluxAgent } from '@persistica/flux-agent';

const NETWORK_ID = process.env.NETWORK_ID!;
const NETWORK_CODE = process.env.NETWORK_CODE!;

// Connect with credentials (passed to authority for validation)
const agent = new FluxAgent(NETWORK_ID);
const connection = await agent.connect(NETWORK_CODE, {
    username: 'alice',
    password: 'hunter2',
});

console.log('✅ Alice connected to the chat network');

// Join a room
const generalChannel = await connection.joinChannel('general');

// Listen for messages
generalChannel.subscribe((message) => {
    const { from, text, at } = message as ChatMessage;
    console.log(\`[\${at}] \${from}: \${text}\`);
});

// Send a message
generalChannel.publish({
    from: 'alice',
    text: 'Hey everyone! 👋',
    at: new Date().toISOString(),
});`;

    protected readonly cameraAuthoritySnippet = `import { FluxAuthority } from '@persistica/flux-authority';

const NETWORK_ID = process.env.NETWORK_ID!;
const NETWORK_ACCESS_TOKEN = process.env.NETWORK_ACCESS_TOKEN!;

const authority = new FluxAuthority(NETWORK_ID);
const connection = await authority.registerAuthority({
    networkAccessToken: NETWORK_ACCESS_TOKEN,

    // Check real credentials here, as in Tutorial 1
    authorizeAgentConnection: async (identification: string) => identification,

    authorizeChannelAccess: async () => false,

    // Only the camera may broadcast. Everyone else may watch.
    authorizeBroadcastAccess: async (broadcastName: string, identification: string) => {
        return identification === 'barn-camera' ? 'broadcaster' : 'receiver';
    },
});

// Creating a Broadcast that exists is not an error
await connection.createBroadcast('barn-cam');`;

    protected readonly cameraBridgeSnippet = `import { installPolyfill } from 'werift/polyfill';
import { FluxAgent } from '@persistica/flux-agent';
import { startRtspBridge } from '@persistica/flux-rtsp';

// WebRTC for Bun: viewers on this network get the video directly
installPolyfill({ mediaRegister: [] });

const agent = new FluxAgent(process.env.NETWORK_ID!);
const connection = await agent.connect('barn-camera');
const broadcast = await connection.joinBroadcast('barn-cam');

startRtspBridge({
    broadcast,
    main: 'rtsp://user:pass@192.168.1.20:554/stream1',
    // Optional: a smaller stream for slow viewers
    sub: 'rtsp://user:pass@192.168.1.20:554/stream2',
});`;

    protected readonly cameraViewerSnippet = `import { FluxAgent } from '@persistica/flux-agent';

const canvas = document.querySelector('canvas')!;
const context = canvas.getContext('2d')!;

const agent = new FluxAgent(NETWORK_ID);
const connection = await agent.connect('viewer-alice');
const broadcast = await connection.joinBroadcast('barn-cam');

const decoder = new VideoDecoder({
    output: (frame) => {
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
        context.drawImage(frame, 0, 0);
        frame.close();
    },
    error: (error) => console.error(error),
});

let decodedTrack: string | undefined;

broadcast.on('frame', ({ track, keyframe, timestamp, data }) => {
    if (track === 'audio') {
        return; // An AudioDecoder works the same way
    }

    // The Relay can move a slow viewer to the sub stream: decode what arrives
    if (track !== decodedTrack) {
        const codec = broadcast.tracks[track]; // For example 'avc1.4d401f'
        if (!keyframe || !codec) {
            return;
        }
        decoder.configure({ codec });
        decodedTrack = track;
    }

    decoder.decode(new EncodedVideoChunk({
        type: keyframe ? 'key' : 'delta',
        timestamp,
        data,
    }));
});

// A new camera stream: configure again at its first keyframe
broadcast.on('tracks', () => {
    decodedTrack = undefined;
});

broadcast.on('state', (state) => console.log('The camera is', state));
// 'lan' when this browser is on the camera's network
broadcast.on('path', (path) => console.log('Video path:', path));`;

    protected copyToClipboard(
        snippetId: string,
        text: string,
    ): void {
        void navigator
            .clipboard
            .writeText(text)
            .then(() => {
                this.copiedSnippet.set(snippetId);
                setTimeout(() => this.copiedSnippet.set(null), 2000);
            });
    }
}
