import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { createWebSocketConnectionManager } from '../src/composables/useWebSocketConnection';

const frames: string[] = [];
const targets: string[] = [];
let socket: Socket;
class Socket {
  constructor() { socket = this; }
  static OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  send(message: string) {
    const frame = JSON.parse(message);
    frames.push(frame.payload.data);
    targets.push(frame.sessionId);
    this.bufferedAmount += message.length;
  }
}
Object.defineProperty(globalThis, 'window', { value: { location: { protocol: 'http:' } } });
Object.defineProperty(globalThis, 'WebSocket', { value: Socket });
mock.timers.enable({ apis: ['setTimeout'] });
const manager = createWebSocketConnectionManager('s', '1', (key: string) => key);
manager.connect('ws://localhost/');
const input = 'a'.repeat(16383) + '😀' + 'b'.repeat(1024 * 1024);
manager.sendSshInput('s', input);
mock.timers.tick(4);
assert.ok(frames.length > 1, 'a ready socket should send multiple paste frames per turn');
assert.ok(frames.length < 64, 'the input queue must yield to other tasks');

for (let turn = 0; frames.join('').length < input.length && turn < 100; turn++) {
  Object.assign(socket!, { bufferedAmount: 0 });
  mock.timers.tick(16);
}
assert.equal(frames.join(''), input);
assert.ok(frames.every(frame => !/[\uD800-\uDBFF]$/.test(frame)));
socket!.bufferedAmount = 256 * 1024 - 1;
const before = frames.length;
manager.sendSshInput('s', 'c'.repeat(64 * 1024));
mock.timers.tick(4);
assert.equal(frames.length, before + 1, 'stop as soon as a frame crosses the pressure threshold');
mock.timers.tick(16);
assert.equal(frames.length, before + 1);
socket!.bufferedAmount = 0;
mock.timers.tick(16);
assert.equal(frames.slice(before).join(''), 'c'.repeat(64 * 1024));
socket!.bufferedAmount = 300000;
manager.sendSshInput('old', 'old input');
socket!.bufferedAmount = 0;
manager.sendSshInput('new', 'new input');
mock.timers.tick(4);
assert.deepEqual(frames.slice(-2), ['old input', 'new input']);
assert.deepEqual(targets.slice(-2), ['old', 'new']);
mock.timers.reset();
