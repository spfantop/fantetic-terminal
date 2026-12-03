const assert = require('node:assert/strict');
const { test } = require('node:test');
const { appendSuspendLogBatch, flushSuspendLogBatcher, finishSuspendLogBatcher, createSuspendLogBatcher } = require('../websocket/suspend-log-batcher');

test('flush waits for earlier writes and preserves split UTF-8 across batches', async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const writes = [];
    createSuspendLogBatcher('ordered', { async writeToLog(path, text) { await gate; writes.push(text); } });
    const first = Buffer.alloc(256 * 1024, 65);
    appendSuspendLogBatch('ordered', first);
    const chinese = Buffer.from('中');
    appendSuspendLogBatch('ordered', chinese.subarray(0, 1));
    let flushed = false;
    const flush = flushSuspendLogBatcher('ordered').then(() => { flushed = true; });
    await new Promise(setImmediate);
    assert.equal(flushed, false);
    release();
    await flush;
    appendSuspendLogBatch('ordered', chinese.subarray(1));
    await finishSuspendLogBatcher('ordered');
    assert.equal(writes.join(''), first.toString() + '中');
});

test('a failed write does not prevent later writes after storage recovers', async () => {
    const writes = [];
    let attempts = 0;
    createSuspendLogBatcher('recovery', { async writeToLog(path, text) {
        if (++attempts === 1) throw new Error('simulated write failure');
        writes.push(text);
    } });
    appendSuspendLogBatch('recovery', Buffer.from('first'));
    await flushSuspendLogBatcher('recovery');
    appendSuspendLogBatch('recovery', Buffer.from('second'), 'stderr');
    await finishSuspendLogBatcher('recovery');
    assert.deepEqual(writes, ['[STDERR] second']);
});
