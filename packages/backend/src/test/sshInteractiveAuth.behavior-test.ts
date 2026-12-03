import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { Client, Server, type ConnectConfig } from 'ssh2';
import { enableKeyboardPasswordAuth } from '../services/ssh-keyboard-auth';
import { establishSshConnection } from '../services/ssh.service';

async function run() {
  const hostKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
  for (const { method, password, expectedPrompts } of [
    { method: 'keyboard-interactive', password: undefined, expectedPrompts: 2 },
    { method: 'keyboard-interactive', password: 'a*b', expectedPrompts: 1 },
    { method: 'keyboard-interactive', password: 'outdated', expectedPrompts: 2 },
    { method: 'password', password: undefined, expectedPrompts: 1 },
    { method: 'password', password: 'a*b', expectedPrompts: 0 },
  ] as const) {
    const server = new Server({ hostKeys: [hostKey] }, connection => {
      connection.on('error', () => { /* Client outcome is asserted below. */ });
      connection.on('ready', () => {
        connection.on('session', accept => {
          accept().on('exec', (acceptExec, rejectExec, info) => {
            if (info.command !== 'echo alive') return rejectExec();
            const channel = acceptExec();
            channel.end('alive');
          });
        });
      });
      connection.on('authentication', context => {
        if (method === 'password' && context.method === 'password') {
          return context.password === 'a*b' ? context.accept() : context.reject(['password']);
        }
        if (method === 'keyboard-interactive' && context.method === 'keyboard-interactive') {
          context.prompt([{ prompt: 'Password: ', echo: false }], answers => {
            if (answers[0] !== 'a*b') return context.reject(['keyboard-interactive']);
            context.prompt([{ prompt: 'Verification code: ', echo: false }], codes => {
              assert.deepEqual(codes, ['123456']);
              context.prompt([], empty => { assert.deepEqual(empty, []); context.accept(); });
            });
          });
          return;
        }
        context.reject([method]);
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    let promptCount = 0;
    const authentication = {
      signal: new AbortController().signal,
      request: async (challenge: { prompts: Array<{ prompt: string }> }) => {
        promptCount++;
        return challenge.prompts.map(prompt => prompt.prompt.includes('code') ? '123456' : 'a*b');
      },
    };
    let client: Client | undefined;
    try {
      client = await establishSshConnection({ id: -1, name: 'Interactive test', host: '127.0.0.1', port: address.port, username: 'test', auth_method: 'password', password, authentication }, 2000);
      assert.ok(client.listenerCount('error') > 0, 'SSH handoff must retain an error handler until close');
      assert.equal(promptCount, expectedPrompts);
      if (method === 'password' && expectedPrompts === 0) {
        const hop = { id: 'hop', host: '127.0.0.1', port: address.port, username: 'test', auth_method: 'password' as const, password: 'wrong' };
        await assert.rejects(establishSshConnection({
          id: -1, name: 'Jump test', host: '127.0.0.1', port: address.port, username: 'test',
          auth_method: 'password', connection_proxy_setting: 'jump', jump_chain: [hop],
        }, 2000), { level: 'client-authentication' });
        const activeClient = client;
        const output = await new Promise<string>((resolve, reject) => {
          activeClient.exec('echo alive', (error, stream) => {
            if (error) return reject(error);
            let text = '';
            stream.on('data', (chunk: Buffer) => { text += chunk.toString(); });
            stream.once('error', reject);
            stream.once('close', () => resolve(text));
          });
        });
        assert.equal(output, 'alive');
      }
    } finally {
      client?.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
  const controller = new AbortController();
  const client = new Client();
  const config: ConnectConfig = { username: 'test' };
  enableKeyboardPasswordAuth(client, config, { signal: controller.signal, request: async () => [] });
  const cancelled = new Promise<Error>(resolve => client.once('error', resolve));
  controller.abort();
  assert.match((await cancelled).message, /cancelled/);
  console.log('SSH interactive authentication passed');
}
void run();
