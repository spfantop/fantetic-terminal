const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { SftpService } = require('../sftp/sftp.service');

test('SFTP editor combines chunks once and preserves the original bytes', async (t) => {
    const stream = new EventEmitter();
    const messages = [];
    const service = new SftpService(new Map([['session', {
        sftp: { createReadStream: () => stream },
        ws: { send: (data) => messages.push(JSON.parse(data)) },
    }]]));
    await service.readFile('session', '/file', 'request', 'utf8');
    const content = Buffer.from('跨块文本'.repeat(256));
    const concat = t.mock.method(Buffer, 'concat');
    for (let i = 0; i < content.length; i += 64) {
        stream.emit('data', content.subarray(i, i + 64));
    }
    assert.equal(concat.mock.callCount(), 0);
    stream.emit('end');
    assert.equal(concat.mock.callCount(), 1);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].payload.rawContentBase64, content.toString('base64'));
    assert.equal(messages[0].payload.encodingUsed, 'utf8');
});

test('SFTP editor reports a final buffer allocation failure once', async (t) => {
    const stream = new EventEmitter();
    const messages = [];
    const service = new SftpService(new Map([['session', {
        sftp: { createReadStream: () => stream },
        ws: { send: (data) => messages.push(JSON.parse(data)) },
    }]]));
    await service.readFile('session', '/file', 'request', 'utf8');
    stream.emit('data', Buffer.from('data'));
    t.mock.method(Buffer, 'concat', () => { throw new RangeError('Buffer allocation failed'); });
    stream.emit('end');
    assert.equal(messages.length, 1);
    assert.equal(messages[0].type, 'sftp:readfile:error');
});
