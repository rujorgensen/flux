import type {
    TChannelName,
    TNetworkId_S,
} from '@flux/shared/types';

export const channelTopic = (
    networkId: TNetworkId_S,
    channelName: TChannelName,
): string => `networks/${networkId}/channels/${channelName}`;

// Mesh copies of Channel messages. The Portal's live packet view reads this key too.
export const channelTrafficKey = (
    topic: string,
): string => `~${topic}`;

// `+{listener}` / `-{listener}`: mesh Processes with Members, and Portal packet views.
export const channelMembershipKey = (
    topic: string,
): string => `~${topic}/members`;
