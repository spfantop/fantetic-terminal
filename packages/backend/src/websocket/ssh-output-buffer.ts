import WebSocket from 'ws';
import type { ClientState } from './types';
import { encodeSshOutputFrame } from './core-server-message';

const MAX_SSH_OUTPUT_FRAME_BYTES = 32 * 1024;
const MAX_PENDING_SSH_OUTPUT_BYTES = 8 * 1024 * 1024;
const SSH_OUTPUT_BUFFERED_AMOUNT_LIMIT = 2 * 1024 * 1024;
const SSH_OUTPUT_BACKPRESSURE_RETRY_MS = 16;
const SSH_OUTPUT_BATCH_WINDOW_MS = 16;
const INTERACTIVE_SSH_OUTPUT_FLUSH_BYTES = 1024;

const pendingDrains = new WeakMap<ClientState, { done: Promise<void>; resolve: () => void }>();

function completeDrain(state: ClientState): void {
    pendingDrains.get(state)?.resolve();
    pendingDrains.delete(state);
}

function pauseSshOutput(state: ClientState): void {
    if (state.isSshOutputPaused || !state.sshShellStream) return;
    state.sshShellStream.pause();
    state.sshShellStream.stderr?.pause();
    state.isSshOutputPaused = true;
}

function resumeSshOutput(state: ClientState): void {
    if (!state.isSshOutputPaused || !state.sshShellStream) return;
    state.sshShellStream.resume();
    state.sshShellStream.stderr?.resume();
    state.isSshOutputPaused = false;
}

function clearScheduledSshOutputFlush(state: ClientState): void {
    if (state.sshOutputFlushTimer) {
        clearTimeout(state.sshOutputFlushTimer);
        state.sshOutputFlushTimer = undefined;
    }
}

function scheduleDelayedFlush(state: ClientState): void {
    if (state.sshOutputFlushTimer || state.ws.readyState !== WebSocket.OPEN) return;
    state.sshOutputFlushTimer = setTimeout(() => {
        state.sshOutputFlushTimer = undefined;
        flushSshOutput(state);
    }, SSH_OUTPUT_BACKPRESSURE_RETRY_MS);
}

function sendSshOutputFrame(state: ClientState, output: Buffer, options: { compress?: boolean } = {}): void {
    if (state.ws.readyState !== WebSocket.OPEN || output.byteLength === 0) return;

    if (state.supportsSshBinaryOutput) {
        state.ws.send(encodeSshOutputFrame(output, true), options);
        return;
    }

    state.ws.send(encodeSshOutputFrame(output, false), options);
}

export function flushSshOutput(state: ClientState): void {
    state.isSshOutputMicrotaskScheduled = false;
    clearScheduledSshOutputFlush(state);
    if (state.ws.readyState !== WebSocket.OPEN) {
        clearSshOutputQueue(state);
        return;
    }

    const chunks = state.pendingSshOutputBuffer ?? [];
    let remaining = state.pendingSshOutputBytes ?? 0;
    let index = 0;
    while (remaining > 0) {
        const size = Math.min(remaining, MAX_SSH_OUTPUT_FRAME_BYTES);
        // Allow for framing plus base64 expansion for older clients.
        const wireBudget = 64 + (state.supportsSshBinaryOutput ? size : 4 * Math.ceil(size / 3));
        if (state.ws.bufferedAmount + wireBudget > SSH_OUTPUT_BUFFERED_AMOUNT_LIMIT) break;

        let chunk: Buffer;
        if (chunks[index].length >= size) {
            chunk = chunks[index].subarray(0, size);
            if (size === chunks[index].length) index++;
            else chunks[index] = chunks[index].subarray(size);
        } else {
            chunk = Buffer.allocUnsafe(size);
            let written = 0;
            while (written < size) {
                const source = chunks[index];
                const count = source.copy(chunk, written, 0, size - written);
                written += count;
                if (count === source.length) index++;
                else chunks[index] = source.subarray(count);
            }
        }
        sendSshOutputFrame(state, chunk, { compress: false });
        remaining -= size;
    }

    state.pendingSshOutputBytes = remaining;
    if (remaining) {
        if (index) chunks.splice(0, index);
        pauseSshOutput(state);
        scheduleDelayedFlush(state);
        return;
    }
    state.pendingSshOutputBuffer = undefined;
    resumeSshOutput(state);
    completeDrain(state);
}

// Queue the disconnect notification after the last output frame, including on slow sockets.
export function drainSshOutput(state: ClientState): Promise<void> {
    const active = pendingDrains.get(state);
    if (active) return active.done;
    flushSshOutput(state);
    if (!state.pendingSshOutputBytes) return Promise.resolve();
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    pendingDrains.set(state, { done, resolve: finish });
    return done;
}

export function scheduleSshOutput(state: ClientState, data: Buffer): void {
    if (state.ws.readyState !== WebSocket.OPEN || data.length === 0) return;

    if (!state.pendingSshOutputBuffer) {
        state.pendingSshOutputBuffer = [];
        state.pendingSshOutputBytes = 0;
    }
    state.pendingSshOutputBuffer.push(data);
    state.pendingSshOutputBytes = (state.pendingSshOutputBytes ?? 0) + data.byteLength;

    if ((state.pendingSshOutputBytes ?? 0) > MAX_PENDING_SSH_OUTPUT_BYTES) {
        pauseSshOutput(state);
    }

    if (state.sshOutputFlushTimer) return;
    if ((state.pendingSshOutputBytes ?? 0) <= INTERACTIVE_SSH_OUTPUT_FLUSH_BYTES) {
        if (state.isSshOutputMicrotaskScheduled) return;
        state.isSshOutputMicrotaskScheduled = true;
        queueMicrotask(() => flushSshOutput(state));
        return;
    }

    state.sshOutputFlushTimer = setTimeout(() => flushSshOutput(state), SSH_OUTPUT_BATCH_WINDOW_MS);
}

export function clearSshOutputQueue(state: ClientState): void {
    clearScheduledSshOutputFlush(state);
    state.isSshOutputMicrotaskScheduled = false;
    state.pendingSshOutputBuffer = undefined;
    state.pendingSshOutputBytes = 0;
    resumeSshOutput(state);
    completeDrain(state);
}
