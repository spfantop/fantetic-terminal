import { strict as assert } from 'node:assert';
import { searchTerminalBuffer } from '../src/utils/terminalSearch';
import { Terminal } from '@xterm/xterm';
import { captureSearchBuffer, terminalRangeMatches } from '../src/utils/terminalSearchBuffer';

export async function checkLiveSearchBuffer() {
  const term = new Terminal({ allowProposedApi: true, cols: 20, rows: 2, scrollback: 2 });
  const write = (s: string) => new Promise<void>(resolve => term.write(s, resolve));
  try {
    await write('ok\r\nERROR\r\nok\r\n');
    let updates = 0;
    const captured = captureSearchBuffer(term, () => { updates++; });
    await write('new\r\n');
    assert.equal(terminalRangeMatches(term, 1, 0, 5, 'ERROR', true), false);
    assert.equal(terminalRangeMatches(term, 0, 0, 5, 'ERROR', true), true);
    assert.equal(captured.liveRow(1), 0);
    assert.equal(captured.getLine(1)?.translateToString(true), 'ERROR');
    assert.equal(captured.getLine(0), undefined);
    assert.equal(captured.changed(), true);
    assert.ok(updates > 0, "live count must be invalidated on output");
    term.resize(12, 2);
    assert.equal(captured.valid(), false);
    captured.dispose();
    await write('\x1bcERROR A\r\nERROR B');
    const scan = (snapshot: ReturnType<typeof captureSearchBuffer>, yieldToHost: () => Promise<void>) =>
      searchTerminalBuffer({ ...snapshot, term: 'ERROR', caseSensitive: true, chunkLines: 1, yieldToHost });
    const first = captureSearchBuffer(term);
    let overwritten = false;
    await scan(first, async () => {
      if (overwritten) return;
      overwritten = true;
      await write('\x1b[1;1H\x1b[2Kok');
    });
    assert.equal(first.changed(), true);
    first.dispose();
    const stable = captureSearchBuffer(term);
    assert.equal((await scan(stable, async () => {})).count, 1);
    assert.equal(stable.changed(), false);
    stable.dispose();

    await write('\x1bcERROR A\r\nERROR B');
    const live = captureSearchBuffer(term);
    const selected: number[] = [];
    await searchTerminalBuffer({
      ...live, term: 'ERROR', caseSensitive: true, chunkLines: 1,
      anchor: { direction: 'next', row: 0, col: 0 },
      onCandidate(position) {
        const row = live.liveRow(position.row);
        assert.ok(live.changed());
        assert.ok(terminalRangeMatches(term, row, position.col, position.length, 'ERROR', true));
        selected.push(row);
        return true;
      },
      yieldToHost: async () => { await write('.'); },
    });
    assert.deepEqual(selected, [1], 'select the next live match while output continues');
    live.dispose();

    await write('\x1bcERROR A\r\nERROR B');
    const reverse = captureSearchBuffer(term);
    let reverseRow = -1;
    let scannedRows = 0;
    await searchTerminalBuffer({
      ...reverse, term: 'ERROR', caseSensitive: true, chunkLines: 1,
      anchor: { direction: 'previous', row: 2, col: 0 },
      onCandidate(position, index) {
        const row = reverse.liveRow(position.row);
        if (!terminalRangeMatches(term, row, position.col, position.length, 'ERROR', true)) return false;
        assert.equal(index, 0);
        reverseRow = row;
        return true;
      },
      yieldToHost: async () => {
        if (++scannedRows === 2) {
          await write('\x1b[2;1H\x1b[2K');
        }
      },
    });
    assert.equal(reverseRow, 0);
    reverse.dispose();
  } finally {
    term.dispose();
  }
}
