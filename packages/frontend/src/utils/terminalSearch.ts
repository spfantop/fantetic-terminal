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

type SearchPageIndex = {
  count: number;
  term: string;
  caseSensitive: boolean;
  cols: number;
  lineCount: number;
  positionLimit: number;
  starts: Array<{ row: number; offset: number }>;
};

export type TerminalSearchAnchor = { row: number; col: number; direction: 'next' | 'previous' | 'current' };

export type TerminalBufferSearchResult = {
  count: number;
  anchorIndex?: number;
  positions: Array<{ row: number; col: number; length: number }>;
  truncated: boolean;
  pageIndex?: SearchPageIndex;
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
  anchor?: TerminalSearchAnchor;
  pageIndex?: SearchPageIndex;
  cols?: number;
  yieldToHost?: () => Promise<void>;
  onProgress?: (count: number) => void;
  candidateIndex?: number;
  onCandidate?: (position: TerminalBufferSearchResult['positions'][number], index: number) => boolean;
};

const defaultYieldToHost = () => new Promise<void>(resolve => setTimeout(resolve, 0));

export async function searchTerminalBuffer({
  getLine, lineCount, term, caseSensitive, signal, cols = 0,
  chunkLines = TERMINAL_SEARCH_CHUNK_LINES, positionLimit = TERMINAL_SEARCH_POSITION_LIMIT,
  positionOffset = 0, anchor, pageIndex, yieldToHost = defaultYieldToHost, onProgress, onCandidate, candidateIndex = positionOffset,
}: TerminalBufferSearchOptions): Promise<TerminalBufferSearchResult> {
  const positions: TerminalBufferSearchResult['positions'] = [];
  if (!term) return { count: 0, positions, truncated: false };
  const matcher = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'gu' : 'giu');
  const cached = !anchor && pageIndex && pageIndex.term === term && pageIndex.caseSensitive === caseSensitive
    && pageIndex.cols === cols && pageIndex.lineCount === lineCount && pageIndex.positionLimit === positionLimit
    ? pageIndex : undefined;
  const page = Math.floor(positionOffset / positionLimit);
  const checkpoint = cached?.starts[page];
  const startsByPage = [{ row: 0, offset: 0 }];
  let count = checkpoint ? page * positionLimit : 0;
  let anchorIndex: number | undefined;
  let candidateAccepted = false;
  type Candidate = { position: TerminalBufferSearchResult['positions'][number]; index: number };
  let beforeAnchor: Candidate | undefined;
  let triedBeforeAnchor = false;
  let wrapCandidate: Candidate | undefined;
  let tail = '';
  let tailStarts: number[] = [];
  let tailEnds: number[] = [];
  for (let row = checkpoint?.row ?? 0; row < lineCount; row++) {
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
    const resumeOffset = row === checkpoint?.row ? checkpoint.offset : 0;
    matcher.lastIndex = resumeOffset;
    const checkAnchor = anchor && Math.abs(row - anchor.row) <= term.length;
    const navigating = !!onCandidate && !candidateAccepted;
    const needsCoordinates = (positions.length < positionLimit || checkAnchor || navigating) && (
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
    matcher.lastIndex = resumeOffset;
    let consumed = resumeOffset;
    let match: RegExpExecArray | null;
    while ((match = matcher.exec(combined))) {
      const retain = count >= positionOffset && positions.length < positionLimit;
      if (retain || (onCandidate && !candidateAccepted)) {
        const start = starts[match.index];
        const position = { row: Math.floor(start / stride), col: start % stride,
          length: ends[matcher.lastIndex - 1] - start };
        if (retain) positions.push(position);
        if (onCandidate && !candidateAccepted) {
          const order = anchor ? start - (anchor.row * stride + anchor.col) : 0;
          if (anchor?.direction === 'previous') {
            wrapCandidate = { position, index: count };
            if (order < 0) beforeAnchor = wrapCandidate;
            else if (beforeAnchor && !triedBeforeAnchor) {
              triedBeforeAnchor = true;
              candidateAccepted = onCandidate(beforeAnchor.position, beforeAnchor.index);
            }
          } else if (anchor) {
            wrapCandidate ??= { position, index: count };
            if (order > 0) candidateAccepted = onCandidate(position, count);
          } else if (count === candidateIndex) {
            candidateAccepted = onCandidate(position, count);
          }
        }
      }
      if (anchor) {
        const order = checkAnchor ? starts[match.index] - (anchor.row * stride + anchor.col) : row - anchor.row;
        if (anchor.direction === 'previous' && order < 0) anchorIndex = count;
        if (anchor.direction === 'next' && order > 0 && anchorIndex === undefined) anchorIndex = count;
        if (anchor.direction === 'current' && order === 0) anchorIndex = count;
      }
      count++;
      consumed = matcher.lastIndex;
      if (cached && checkpoint && (positions.length === positionLimit || count === cached.count)) {
        return { count: cached.count, positions, truncated: cached.count > positions.length, pageIndex: cached };
      }
      if (!cached && positionLimit > 0 && count % positionLimit === 0) {
        // A non-overlapping match ended here, so no wrapped prefix needs to be stored.
        startsByPage.push({ row, offset: consumed - tail.length });
      }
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
  const fallback = beforeAnchor ?? wrapCandidate;
  if (!signal?.aborted && onCandidate && !candidateAccepted && fallback) {
    if (!(beforeAnchor && triedBeforeAnchor)) candidateAccepted = onCandidate(fallback.position, fallback.index);
    // A live terminal can overwrite a candidate during a yield. Recover in navigation
    // order using the scan's checkpoints, keeping at most one extra page in memory.
    if (!candidateAccepted && anchor && positionLimit > 0) {
      const index = { term, caseSensitive, cols, lineCount, positionLimit, count, starts: startsByPage };
      const step = anchor.direction === 'previous' ? -1 : 1;
      let loadedOffset = -1;
      let loadedPositions = positions;
      for (let distance = 1; distance < count && !signal?.aborted; distance++) {
        const target = (fallback.index + step * distance + count) % count;
        const offset = Math.floor(target / positionLimit) * positionLimit;
        if (loadedOffset !== offset) {
          loadedPositions = offset === positionOffset ? positions : (await searchTerminalBuffer({
            getLine, lineCount, term, caseSensitive, signal, cols, chunkLines, positionLimit,
            positionOffset: offset, pageIndex: index, yieldToHost,
          })).positions;
          loadedOffset = offset;
        }
        const position = loadedPositions[target - offset];
        if (!signal?.aborted && position && onCandidate(position, target)) break;
      }
    }
  }
  const total = cached?.count ?? count;
  if (!signal?.aborted) onProgress?.(total);
  return {
    anchorIndex: anchor && count ? anchorIndex ?? (anchor.direction === 'next' ? 0 : anchor.direction === 'previous' ? count - 1 : -1) : undefined,
    count: total, positions, truncated: total > positions.length,
    pageIndex: signal?.aborted ? undefined : cached ?? {
      term, caseSensitive, cols, lineCount, positionLimit, count, starts: startsByPage,
    },
  };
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
