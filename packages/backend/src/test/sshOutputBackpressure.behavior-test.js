const assert = require('node:assert/strict');
const { drainSshOutput, flushSshOutput, scheduleSshOutput, clearSshOutputQueue } = require('../websocket/ssh-output-buffer');
async function run(binary) {
    const frames = [];
    const ws = {
        readyState: 1, bufferedAmount: 0,
        send(frame) {
            this.bufferedAmount += Buffer.byteLength(frame);
            frames.push(binary ? frame.subarray(4) : Buffer.from(JSON.parse(frame).payload, 'base64'));
        },
    };
    const state = { ws, supportsSshBinaryOutput: binary };
    const chunks = Array.from({ length: 128 }, (_, i) => Buffer.alloc(65536 + i, i));
    for (const chunk of chunks) scheduleSshOutput(state, chunk);
    flushSshOutput(state);
    assert.ok(ws.bufferedAmount <= 2 * 1024 * 1024);
    assert.ok(state.pendingSshOutputBytes > 0);
    const echo = [];
    scheduleSshOutput({ ws: { readyState: 1, bufferedAmount: 0, send: frame => echo.push(frame) } }, Buffer.from('x'));
    await Promise.resolve();
    assert.equal(echo.length, 1);
    const drained = drainSshOutput(state);
    assert.equal(drainSshOutput(state), drained);
    while (state.pendingSshOutputBytes) {
        ws.bufferedAmount = 0;
        flushSshOutput(state);
        assert.ok(ws.bufferedAmount <= 2 * 1024 * 1024);
    }
    await drained;
    clearSshOutputQueue(state);
    assert.deepEqual(Buffer.concat(frames), Buffer.concat(chunks));
}
(async () => { await run(true); await run(false); })().catch(error => { console.error(error); process.exit(1); });
