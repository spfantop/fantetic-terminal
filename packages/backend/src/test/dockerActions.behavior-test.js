const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { test, mock } = require('node:test');
const { handleDockerCommand, handleDockerGetStats } = require('../websocket/handlers/docker.handler');
const { clientStates, settingsService } = require('../websocket/state');

test('Docker actions reject invalid targets before SSH and log one sanitized command failure', async () => {
    mock.method(settingsService, 'getSetting', async () => 'true');
    const messages = [];
    const ws = { readyState: 1, send: data => messages.push(JSON.parse(data)) };
    const commands = [];
    const logs = [];
    mock.method(console, 'error', line => logs.push(line));
    const client = {
        exec(command, options, callback) {
            commands.push(command);
            const stream = new EventEmitter();
            stream.stderr = new PassThrough();
            callback(null, stream);
            stream.stderr.emit('data', Buffer.from('private diagnostic text'));
            stream.emit('close', 42);
        },
    };
    clientStates.set('fixture', { ws, sshClient: client, dbConnectionId: 17 });
    try {
        for (const containerId of ['bad name', '-invalid', 'target\n', '', 123]) {
            await handleDockerCommand(ws, 'fixture', { command: 'stop', containerId });
            await handleDockerGetStats(ws, 'fixture', { containerId });
        }
        assert.deepEqual(commands, []);
        assert.equal(messages.filter(message => message.type.endsWith(':error')).length, 10);
        await handleDockerCommand(ws, 'fixture', { command: 'stop', containerId: 'app.test-1' });
        assert.deepEqual(commands, ['docker stop app.test-1']);
        assert.equal(logs.length, 1);
        assert.match(logs[0], /"connectionId":17/);
        assert.match(logs[0], /"exitCode":42/);
        assert.doesNotMatch(logs[0], /private diagnostic text/);
    } finally {
        clientStates.delete('fixture');
        mock.restoreAll();
    }
});
