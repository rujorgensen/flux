/**
 * Route messages to the correct process if necessary.
 */
import {
    type TCallbackFunction,
    type TMachineAddress,
    type TProcessId,
    type TProcessAddress,
    splitProcessAddress,
} from '@flux/shared/types';
import {
    type RedisConnection,
    getMeshRedisConnection,
} from './redis/redis-connection.class';
import {
    readProcessId,
    readProcessAddress,
    readMachineAddress,
} from './addressing.utils';
import { PicoLogger } from '@utils/pico-logger';
import type { MachinePath } from './machine-path/machine-path.class';
import { encodeDirectFrame } from './machine-path/frame.utils';

export class ProcessMessageRouter {
    private readonly machineAddress: TMachineAddress = readMachineAddress();
    private readonly processAddress: TProcessAddress = readProcessAddress();
    private readonly processId: TProcessId = readProcessId();
    private readonly redisConnection: RedisConnection = getMeshRedisConnection();
    private readonly localCallbacks: Set<TCallbackFunction> = new Set();

    constructor(
        private readonly machinePath: MachinePath,
    ) { }

    /**
     * Sends a message to a process.
     * 
     * @param { TProcessAddress } address - The destination process address
     * @param { string } message - The message to route
     */
    public message(
        address: TProcessAddress,
        message: string,
    ): void {
        const [machineAddress, processId] = splitProcessAddress(address);

        // * Not on the same machine
        if (machineAddress !== this.machineAddress) {
            PicoLogger.log('🛣️ Routing message to machine', 'routing');

            void this.redisConnection.directPublish(address, message);

            return;
        }

        // * Not on the same process
        if (processId !== this.processId) {
            PicoLogger.log('🛣️ Routing message to process', 'routing');

            if (!this.machinePath.send(address, encodeDirectFrame(address, message))) {
                void this.redisConnection.directPublish(address, message);
            }

            return;
        }

        // * This must be to local process
        PicoLogger.log('🛣️ Routing message to local', 'routing');
        for (const localCallback of this.localCallbacks) {
            localCallback(message);
        }
    }

    /**
     * Subscribes to messages for the local process.
     * 
     * @param { TCallbackFunction } onMessage - Callback to invoke when a message is received
     */
    public subscribe(
        onMessage: TCallbackFunction,
    ): void {
        console.log('🗒️ Subscribing process', this.processAddress);

        this.localCallbacks.add(onMessage);

        //  Listen to remote
        this.redisConnection.subscribe(this.processAddress, onMessage);
    }

}
