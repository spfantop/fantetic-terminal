import type { ISearchOptions } from '@xterm/addon-search';

export const TERMINAL_SEARCH_DELAY_MS = 180;
export const TERMINAL_SEARCH_HIGHLIGHT_LIMIT = 200;
export const TERMINAL_SEARCH_DECORATION_LINE_LIMIT = 1000;
export const TERMINAL_SEARCH_DECORATION_COLUMN_LIMIT = 512;
export const TERMINAL_SEARCH_CHUNK_LINES = 128;
export const TERMINAL_SEARCH_POSITION_LIMIT = 2000;

const TERMINAL_SEARCH_DECORATIONS = {
  matchBackground: '#1D4ED8',
  matchBorder: '#93C5FD',
  matchOverviewRuler: '#1D4ED8',
  activeMatchBackground: '#F59E0B',
  activeMatchBorder: '#FDE68A',
  activeMatchColorOverviewRuler: '#F59E0B',
};

export const TERMINAL_SEARCH_ACTIVE_BACKGROUND = TERMINAL_SEARCH_DECORATIONS.activeMatchBackground;

export const createTerminalSearchOptions = (caseSensitive: boolean, decorateMatches = true): ISearchOptions => ({
  incremental: false,
  caseSensitive,
  decorations: decorateMatches ? TERMINAL_SEARCH_DECORATIONS : undefined,
});

export const TERMINAL_SEARCH_OPTIONS = createTerminalSearchOptions(false);

export const shouldDecorateTerminalSearch = ({
  bufferLineCount,
  cols,
}: {
  bufferLineCount: number;
  cols: number;
}) => bufferLineCount <= TERMINAL_SEARCH_DECORATION_LINE_LIMIT
  && cols <= TERMINAL_SEARCH_DECORATION_COLUMN_LIMIT;

export type TerminalSearchLine = {
  length?: number;
  isWrapped?: boolean;
  translateToString(trimRight?: boolean): string;
  getCell?: (index: number) => { getCode?: () => number; getChars?: () => string; getWidth?: () => number } | undefined;
};

export type TerminalBufferSearchResult = {
  count: number;
  positions: Array<{ row: number; col: number; length: number }>;
  truncated: boolean;
};

type TerminalBufferSearchOptions = {
  getLine(row: number): TerminalSearchLine | undefined;
  lineCount: number;
  term: string;
  caseSensitive: boolean;
  signal?: { readonly aborted: boolean };
  chunkLines?: number;
  positionLimit?: number;
  positionOffset?: number;
  cols?: number;
  yieldToHost?: () => Promise<void>;
  onProgress?: (count: number) => void;
};

const defaultYieldToHost = () => new Promise<void>(resolve => setTimeout(resolve, 0));

export async function searchTerminalBuffer({
  getLine, lineCount, term, caseSensitive, signal, cols = 0,
  chunkLines = TERMINAL_SEARCH_CHUNK_LINES, positionLimit = TERMINAL_SEARCH_POSITION_LIMIT,
  positionOffset = 0, yieldToHost = defaultYieldToHost, onProgress,
}: TerminalBufferSearchOptions): Promise<TerminalBufferSearchResult> {
  const positions: TerminalBufferSearchResult['positions'] = [];
  if (!term) return { count: 0, positions, truncated: false };
  const matcher = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'gu' : 'giu');
  let count = 0;
  let tail = '';
  let tailStarts: number[] = [];
  let tailEnds: number[] = [];
  for (let row = 0; row < lineCount; row++) {
    if (signal?.aborted) break;
    const line = getLine(row);
    if (!line?.isWrapped) {
      tail = '';
      tailStarts = [];
      tailEnds = [];
    }
    const next = getLine(row + 1);
    let text = line?.translateToString(!next?.isWrapped) ?? '';
    if (next?.isWrapped && line?.length && next.getCell?.(0)?.getWidth?.() === 2
      && line.getCell?.(line.length - 1)?.getCode?.() === 0) text = text.slice(0, -1);
    const combined = tail + text;
    matcher.lastIndex = 0;
    const needsCoordinates = positions.length < positionLimit && (
      !!next?.isWrapped || matcher.test(combined)
    );
    const starts = tailStarts;
    const ends = tailEnds;
    const stride = cols || Math.max(1, text.length * 2);
    let column = 0;
    for (let offset = 0; needsCoordinates && offset < text.length;) {
      const cell = line?.getCell?.(column);
      const width = cell?.getWidth?.() || 1;
      const units = cell?.getChars?.().length || 1;
      for (let unit = 0; unit < units && offset < text.length; unit++, offset++) {
        starts.push(row * stride + column);
        ends.push(row * stride + column + width);
      }
      column += width;
    }
    matcher.lastIndex = 0;
    let consumed = 0;
    let match: RegExpExecArray | null;
    while ((match = matcher.exec(combined))) {
      if (count >= positionOffset && positions.length < positionLimit) {
        const start = starts[match.index];
        positions.push({ row: Math.floor(start / stride), col: start % stride,
          length: ends[matcher.lastIndex - 1] - start });
      }
      count++;
      consumed = matcher.lastIndex;
    }
    // Only the unmatched suffix can continue on the next soft-wrapped row.
    const keepFrom = Math.max(consumed, combined.length - term.length + 1);
    tail = combined.slice(keepFrom);
    tailStarts = starts.slice(keepFrom);
    tailEnds = ends.slice(keepFrom);
    if (row % chunkLines === chunkLines - 1) {
      onProgress?.(count);
      await yieldToHost();
    }
  }
  onProgress?.(count);
  return { count, positions, truncated: count > positions.length };
}

type TimeoutHandle = ReturnType<typeof setTimeout>;

type TerminalSearchTimer = {
  setTimeout(callback: () => void, delay: number): TimeoutHandle;
  clearTimeout(handle: TimeoutHandle): void;
};

type CreateTerminalSearchSchedulerOptions<T> = {
  onSearch(request: T): void;
  delayMs?: number;
  timer?: TerminalSearchTimer;
};

export function createTerminalSearchScheduler<T>({
  onSearch,
  delayMs = TERMINAL_SEARCH_DELAY_MS,
  timer = globalThis,
}: CreateTerminalSearchSchedulerOptions<T>) {
  let pendingTimer: TimeoutHandle | null = null;

  const cancel = () => {
    if (pendingTimer === null) return;
    timer.clearTimeout(pendingTimer);
    pendingTimer = null;
  };

  const schedule = (request: T) => {
    cancel();
    pendingTimer = timer.setTimeout(() => {
      pendingTimer = null;
      onSearch(request);
    }, delayMs);
  };

  const runNow = (request: T) => {
    cancel();
    onSearch(request);
  };

  return { schedule, runNow, cancel };
}
