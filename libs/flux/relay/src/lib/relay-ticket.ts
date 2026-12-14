/**
 * The ticket that lets a client open a socket to the Media Relay (ADR-0006).
 * The Mesh signs it after a Broadcast join, so the Relay trusts the role
 * without a database. Each ticket works once. A Relay socket lives only as
 * long as its ticket: the client sends a new one before it expires, and gets
 * it from a join, so the Authority decides again each time. An Agent that
 * lost its access loses the Relay socket within the ticket's lifetime.
 */
import * as jwt from 'jsonwebtoken';
import {
    type TBroadcastName,
    type TBroadcastRole,
    isBroadcastName,
    isBroadcastRole,
} from '@flux/shared/types';

export interface IRelayTicket {
    readonly networkId: string;
    readonly broadcast: TBroadcastName;
    readonly role: TBroadcastRole;
    /** The client's Mesh address: one ticket per socket. */
    readonly address: string;
    /** Broadcaster only: above this ingest bitrate of the main Track, the Relay drops it (FLUX-29). */
    readonly maxIngestKbps?: number;
}

export interface IVerifiedRelayTicket extends IRelayTicket {
    /** Unique per ticket, to refuse a second use. */
    readonly id: string;
    /** Seconds since the epoch. */
    readonly issuedAt: number;
    /** Expiry, seconds since the epoch. */
    readonly expiresAt: number;
}

export const RELAY_TICKET_TTL_SECONDS: number = 300;

export const signRelayTicket = (
    ticket: IRelayTicket,
    secret: string,
): string => jwt.sign(
    { ...ticket },
    secret,
    { expiresIn: RELAY_TICKET_TTL_SECONDS, jwtid: crypto.randomUUID() },
);

/** Throws if the ticket is not signed with `secret`, has expired, or is malformed. */
export const verifyRelayTicketOrThrow = (
    token: string,
    secret: string,
): IVerifiedRelayTicket => {
    const payload: string | jwt.JwtPayload = jwt.verify(token, secret);

    if ((typeof payload === 'string')
        || (typeof payload['networkId'] !== 'string')
        || (typeof payload['address'] !== 'string')
        || (typeof payload['broadcast'] !== 'string') || !isBroadcastName(payload['broadcast'])
        || !isBroadcastRole(payload['role'])
        || (typeof payload.jti !== 'string')
        || (typeof payload.iat !== 'number')
        || (typeof payload.exp !== 'number')
        || ((payload['maxIngestKbps'] !== undefined) && (typeof payload['maxIngestKbps'] !== 'number'))) {
        throw new Error('Malformed Relay ticket');
    }

    return {
        networkId: payload['networkId'],
        broadcast: payload['broadcast'],
        role: payload['role'],
        address: payload['address'],
        maxIngestKbps: payload['maxIngestKbps'],
        id: payload.jti,
        issuedAt: payload.iat,
        expiresAt: payload.exp,
    };
};
