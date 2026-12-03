import { strict as assert } from 'node:assert';
import { Terminal } from '@xterm/xterm';
import { captureSearchBuffer, terminalRangeMatches } from '../src/utils/terminalSearchBuffer';

export async function checkLiveSearchBuffer() {
  const term = new Terminal({ allowProposedApi: true, cols: 20, rows: 2, scrollback: 2 });
  const write = (s: string) => new Promise<void>(resolve => term.write(s, resolve));
  try {
    await write('ok\r\nERROR\r\nok\r\n');
    const captured = captureSearchBuffer(term);
    await write('new\r\n');
    assert.equal(terminalRangeMatches(term, 1, 0, 5, 'ERROR', true), false);
    assert.equal(terminalRangeMatches(term, 0, 0, 5, 'ERROR', true), true);
    assert.equal(captured.liveRow(1), 0);
    assert.equal(captured.getLine(1)?.translateToString(true), 'ERROR');
    assert.equal(captured.getLine(0), undefined);
    assert.equal(captured.changed(), true);
    term.resize(12, 2);
    assert.equal(captured.valid(), false);
    captured.dispose();
  } finally {
    term.dispose();
  }
}
