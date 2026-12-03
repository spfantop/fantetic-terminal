import type { ClientState } from './types';

export type SshInputChunk = string | Buffer;

const MAX_PENDING_SSH_INPUT_BYTES = 8 * 1024 * 1024;
const SSH_INPUT_OVERFLOW_WARN_INTERVAL_MS = 5000;

const INPUT_WRITE_BYTES = 64 * 1024;

function notifyRejectedInput(state: ClientState): void {
    const now = Date.now();
    if (now - (state.lastSshInputOverflowWarnAt ?? 0) < SSH_INPUT_OVERFLOW_WARN_INTERVAL_MS) return;
    state.lastSshInputOverflowWarnAt = now;
    if (state.ws.readyState === 1) state.ws.send(JSON.stringify({ type: 'ssh:input-rejected' }));
}

function attachDrainHandler(state: ClientState): void {
    if (state.sshInputDrainHandler || !state.sshShellStream) {
        return;
    }

    const handler = () => {
        state.sshInputDrainHandler = undefined;
        state.isSshInputBackpressured = false;
        flushSshInput(state);
    };

    state.sshInputDrainHandler = handler;
    state.sshShellStream.once('drain', handler);
}

export function flushSshInput(state: ClientState): void {
    const stream = state.sshShellStream;
    const queue = state.pendingSshInputBuffer;
    if (!stream || !state.isShellReady || state.isSshInputBackpressured || !queue) return;

    let consumed = 0;
    while (consumed < queue.length) {
        const next = queue[consumed];
        const batch = next.subarray(0, INPUT_WRITE_BYTES);
        const writable = stream.write(batch);
        if (process.env.SESSION_RECORD_INPUT !== 'false') state.sessionRecorder?.recordInput(batch);
        state.pendingSshInputByteCount = (state.pendingSshInputByteCount ?? 0) - batch.length;
        if (batch.length === next.length) consumed++;
        else queue[consumed] = next.subarray(batch.length);
        if (!writable) {
            state.isSshInputBackpressured = true;
            attachDrainHandler(state);
            break;
        }
    }
    if (consumed) queue.splice(0, consumed);
}

export function writeSshInput(state: ClientState, data: SshInputChunk): void {
    if (!state.sshShellStream || !state.isShellReady || !data.length) return;
    const size = typeof data === 'string' ? Buffer.byteLength(data) : data.length;
    const pending = state.pendingSshInputByteCount ?? 0;
    if (size + pending > MAX_PENDING_SSH_INPUT_BYTES) {
        notifyRejectedInput(state);
        return;
    }
    (state.pendingSshInputBuffer ??= []).push(typeof data === 'string' ? Buffer.from(data) : data);
    state.pendingSshInputByteCount = pending + size;
    flushSshInput(state);
}

export function clearSshInputQueue(state: ClientState): void {
    if (state.sshShellStream && state.sshInputDrainHandler) {
        state.sshShellStream.off('drain', state.sshInputDrainHandler);
    }

    if (state.pendingSshInputByteCount) notifyRejectedInput(state);
    state.pendingSshInputBuffer = undefined;
    state.pendingSshInputByteCount = 0;
    state.isSshInputBackpressured = false;
    state.sshInputDrainHandler = undefined;
}
