/**
 * Route messages to the correct destination.
 */
import {
    type TAddress,
    type TClientId,
    type TMachineAddress,
    type TProcessId,
    type TProcessAddress,
    splitAddressOrThrow,
} from '@flux/shared/types';
import { readMachineAddress, readProcessId, processInboxChannel } from './addressing.utils';
import type { MachinePath } from './machine-path/machine-path.class';
import { encodeDirectFrame } from './machine-path/frame.utils';
import {
    type RedisConnection,
    getMeshRedisConnection,
} from './redis/redis-connection.class';
import { PicoLogger } from '@utils/pico-logger';

export class OutgoingMessageRouter {
    private readonly processId: TProcessId = readProcessId();
    private readonly machineAddress: TMachineAddress = readMachineAddress();

    private readonly redisConnection: RedisConnection = getMeshRedisConnection();

    constructor(
        private readonly machinePath: MachinePath,
        private readonly passToLocalClientOrThrowUnknownClient: (
            clientId: TClientId,
            message: string,
        ) => void,
    ) {
        console.log(
            `Created MessageRouter on machine address: ${this.machineAddress}, process id: ${this.processId}`
        );
    }

    /**
     * Routes a message to the correct destination.
     * 
     * @param { TAddress } address - The destination address
     * @param { string } message - The message to route
     */
    public message(
        address: TAddress,
        message: string,
    ): void {
        const [machineAddress, processId, clientId] = splitAddressOrThrow(address);

        // * On another process: the machine path when on this machine and its link is up,
        // * else the destination process inbox on Redis.
        if ((machineAddress !== this.machineAddress) || (processId !== this.processId)) {
            PicoLogger.log(`🛣️ Routing message from process '${this.machineAddress}/${this.processId}' to process '${machineAddress}/${processId}'`, 'routing');

            const destination: TProcessAddress = `${machineAddress}/${processId}`;
            const frame: string = encodeDirectFrame(address, message);

            if ((machineAddress !== this.machineAddress) || !this.machinePath.send(destination, frame)) {
                void this.redisConnection.directPublish(processInboxChannel(destination), frame);
            }

            return;
        }

        // * On the same machine and process
        PicoLogger.log('🛣️ Routing message to local client', 'routing');

        this.passToLocalClientOrThrowUnknownClient(clientId, message);
    }
}
