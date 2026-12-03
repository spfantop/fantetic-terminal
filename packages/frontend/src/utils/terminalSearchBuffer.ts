import type { Terminal } from '@xterm/xterm';

// Anchor near the newest line so rolling scrollback can still resolve earlier surviving rows.
export function captureSearchBuffer(term: Terminal, onChanged?: () => void) {
  const buffer = term.buffer.active;
  const cols = term.cols;
  const lineCount = buffer.length;
  const anchorRow = lineCount - 1;
  const marker = buffer.type === 'normal' ? term.registerMarker(anchorRow - buffer.baseY - buffer.cursorY) : undefined;
  let dirty = false;
  const parsed = term.onWriteParsed(() => {
    dirty = true;
    onChanged?.();
  });
  const valid = () => term.cols === cols && buffer === term.buffer.active && !marker?.isDisposed;
  const liveRow = (row: number) => row + (marker ? marker.line - anchorRow : 0);
  return {
    cols, lineCount, liveRow, valid,
    changed: () => dirty || !valid() || liveRow(0) !== 0,
    getLine: (row: number) => valid() && row < lineCount && liveRow(row) >= 0 ? buffer.getLine(liveRow(row)) : undefined,
    dispose: () => { parsed.dispose(); marker?.dispose(); },
  };
}

// Match the search scanner's treatment of soft wraps, including wide-cell padding.
export function terminalRangeMatches(term: Terminal, row: number, col: number, length: number, query: string, caseSensitive: boolean) {
  const buffer = term.buffer.active;
  let remaining = length;
  let text = '';
  while (remaining > 0) {
    const line = buffer.getLine(row);
    if (!line) return false;
    const count = Math.min(remaining, term.cols - col);
    if (count <= 0) return false;
    remaining -= count;
    let part = line.translateToString(false, col, col + count);
    if (remaining) {
      const next = buffer.getLine(row + 1);
      if (!next?.isWrapped) return false;
      if (next.getCell(0)?.getWidth() === 2 && line.getCell(term.cols - 1)?.getCode() === 0) part = part.slice(0, -1);
    }
    text += part;
    row++;
    col = 0;
  }
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(escaped, caseSensitive ? 'u' : 'iu').test(text);
}
