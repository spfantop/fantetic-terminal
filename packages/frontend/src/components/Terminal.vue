<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount, watch, nextTick, watchEffect } from 'vue';
import { useI18n } from 'vue-i18n';
import { captureSearchBuffer, terminalRangeMatches } from '../utils/terminalSearchBuffer';
import { Terminal, IDisposable } from '@xterm/xterm';
import { useDeviceDetection } from '../composables/useDeviceDetection';
import { useAppearanceStore } from '../stores/appearance.store';
import { useSettingsStore } from '../stores/settings.store';
import { storeToRefs } from 'pinia';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from 'xterm-addon-web-links';
import { SearchAddon } from '@xterm/addon-search';
import '@xterm/xterm/css/xterm.css';
import { useWorkspaceEventEmitter, useWorkspaceEventOff, useWorkspaceEventSubscriber } from '../composables/workspaceEvents';
import type { WorkspaceEventPayloads } from '../composables/workspaceEvents';
import { debugLog } from '../composables/useDebugLog';
import {
  calculateTerminalZoomPercent,
  clampTerminalFontSize,
  isTerminalZoomReset,
  resolveTerminalWheelZoomUpdate,
  TERMINAL_TOUCH_ZOOM_MAX_FONT_SIZE,
  TERMINAL_ZOOM_MIN_FONT_SIZE,
  TERMINAL_ZOOM_POPUP_HIDE_DELAY,
} from '../utils/terminalZoom';
import {
  createTerminalSearchScheduler,
  createTerminalSearchOptions,
  shouldDecorateTerminalSearch,
  TERMINAL_SEARCH_HIGHLIGHT_LIMIT,
  TERMINAL_SEARCH_POSITION_LIMIT,
  searchTerminalBuffer,
  type TerminalBufferSearchResult,
  TERMINAL_SEARCH_ACTIVE_BACKGROUND,
} from '../utils/terminalSearch';
import {
  hasTerminalBufferWrappedLines,
  resolveTerminalSingleLineOutputCols,
  TERMINAL_SINGLE_LINE_MAX_COLS,
  TERMINAL_SINGLE_LINE_MIN_COLS,
} from '../utils/terminalLineOutput';


// 定义 props 和 emits
const props = defineProps<{
  sessionId: string; // 会话 ID
  isActive: boolean; // 标记此终端是否为活动标签页
  stream?: ReadableStream<string>; // 用于接收来自 WebSocket 的数据流 (可选)
  options?: object; // xterm 的配置选项
  terminalInputHandler?: (sessionId: string, data: string, batched?: boolean) => void;
  singleLineOutput?: boolean;
}>();



const emitWorkspaceEvent = useWorkspaceEventEmitter(); // +++ 获取事件发射器 +++
const subscribeToWorkspaceEvent = useWorkspaceEventSubscriber();
const unsubscribeFromWorkspaceEvent = useWorkspaceEventOff();
const { t } = useI18n();

const terminalRef = ref<HTMLElement | null>(null); // xterm 挂载点的引用 (内部容器)
const terminalOuterWrapperRef = ref<HTMLElement | null>(null); // 最外层容器的引用，用于背景图
const singleLineContentWidth = ref<string | null>(null);
let terminal: Terminal | null = null;
let fitAddon: FitAddon | null = null;
let searchAddon: SearchAddon | null = null; // *** 添加 searchAddon 变量 ***
let searchResultDisposable: IDisposable | null = null;
let singleLineOutputWriteDisposable: IDisposable | null = null;
let webLinksAddonDisposable: IDisposable | null = null;
let resizeObserver: ResizeObserver | null = null;
let resizeObserverWindow: Window | null = null;
let observedElement: HTMLElement | null = null; // +++ Store the observed element +++
let selectionListenerDisposable: IDisposable | null = null; // +++ 提升声明并添加类型 +++
let resizeAnimationFrameId: number | null = null;
let resizeAnimationFrameWindow: Window | null = null;
let singleLineGrowthAnimationFrameId: number | null = null;
let singleLineGrowthAnimationFrameWindow: Window | null = null;
let pendingFitOptions: { forceFit: boolean; forceResizeEmit: boolean; pixelSize?: TerminalPixelSize } = { forceFit: false, forceResizeEmit: false };
let resizeEmitTimer: number | null = null;
let pendingResizeDimensions: TerminalDimensions | null = null;
let stabilizedResizeTimer: number | null = null;
let lastObservedSize: TerminalPixelSize | null = null;
let lastAppliedDimensions: TerminalDimensions | null = null;
let lastEmittedDimensions: TerminalDimensions | null = null;
let lastStableSize: TerminalPixelSize | null = null;
let cachedFitMetrics: TerminalFitMetrics | null = null;
let resizeTransactionDepth = 0;
let hasDeferredFitDuringResize = false;
let resizeTransactionSettleTimer: number | null = null;
let zoomPopupHideTimer: number | null = null;
let terminalClipboardKeydownTargets: HTMLElement[] = [];
const terminalSearchInputRef = ref<HTMLInputElement | null>(null);
const terminalSearchVisible = ref(false);
const terminalSearchTerm = ref('');
const terminalSearchCaseSensitive = ref(false);
const terminalSearchResultIndex = ref(-1);
const terminalSearchResultCount = ref(0);
const terminalSearchResultCountLimited = ref(false);
const terminalSearchResultCountExact = ref(false);
let lastTerminalSearchDecorated: boolean | null = null;
const terminalSearchDecorations: IDisposable[] = [];
let terminalSearchAbortController: AbortController | null = null;
let terminalSearchGeneration = 0;
let terminalSearchPositions: TerminalBufferSearchResult['positions'] = [];
let terminalSearchPositionIndex = -1;
let searchPageOffset = 0;
let terminalSearchPositionTerm = '';
const terminalSearchRunning = ref(false);
let terminalSearchRefreshTimer: number | null = null;
const terminalScrollbarVisible = ref(false);
let terminalScrollbarHideTimer: number | null = null;
let terminalViewportElement: HTMLElement | null = null;
let terminalPointerInsideViewport = false;
const terminalSearchResultCurrent = computed(() => (
  terminalSearchResultIndex.value >= 0
    ? terminalSearchResultIndex.value + 1
    : terminalSearchResultCount.value > 0 ? 1 : 0
));
const terminalSearchResultTotal = computed(() => (
  terminalSearchResultCountExact.value
    ? String(terminalSearchResultCount.value)
    : terminalSearchResultCountLimited.value
    ? '?'
    : terminalSearchResultCount.value >= TERMINAL_SEARCH_HIGHLIGHT_LIMIT
    ? `${TERMINAL_SEARCH_HIGHLIGHT_LIMIT}+`
    : String(terminalSearchResultCount.value)
));
const terminalSearchResultLabel = computed(() => (
  terminalSearchRunning.value
    ? `${terminalSearchResultCount.value}+`
    : `${terminalSearchResultCurrent.value}/${terminalSearchResultTotal.value}`
));
const terminalSearchCaseSensitiveLabel = computed(() => (
  terminalSearchCaseSensitive.value
    ? t('terminal.search.disableCaseSensitive', '关闭大小写匹配')
    : t('terminal.search.enableCaseSensitive', '开启大小写匹配')
));
const RESIZE_THRESHOLD = 0.5; // px
const RESIZE_EMIT_DELAY = 150;
const STABILIZED_RESIZE_DELAY = 150;
const RESIZE_TRANSACTION_SETTLE_DELAY = 80;
const TERMINAL_RESIZE_EVENT = 'terminal:resize-request';
let singleLineOutputCols = TERMINAL_SINGLE_LINE_MIN_COLS;

type TerminalDimensions = {
  cols: number;
  rows: number;
};

type TerminalPixelSize = {
  width: number;
  height: number;
};

type TerminalFitMetrics = {
  cellWidth: number;
  cellHeight: number;
  paddingHorizontal: number;
  paddingVertical: number;
  scrollbarWidth: number;
};

type XtermInternalCore = {
  _renderService?: {
    dimensions?: {
      css?: {
        cell?: {
          width?: number;
          height?: number;
        };
      };
    };
  };
};


const { isMobile } = useDeviceDetection(); // 设备检测

let initialPinchDistance = 0;
let currentFontSizeOnPinchStart = 0;

// --- Appearance Store ---
const appearanceStore = useAppearanceStore();
const {
  effectiveTerminalTheme,
  currentTerminalFontFamily,
  currentTerminalFontSize,
  // --- 文字描边和阴影状态 ---
  terminalTextStrokeEnabled,
  terminalTextStrokeWidth,
  terminalTextStrokeColor,
  terminalTextShadowEnabled,
  terminalTextShadowOffsetX,
  terminalTextShadowOffsetY,
  terminalTextShadowBlur,
  terminalTextShadowColor,
  shouldUseTerminalAutomaticTextShadow,
  initialAppearanceDataLoaded, 
} = storeToRefs(appearanceStore);
const terminalThemeSignature = computed(() => JSON.stringify(effectiveTerminalTheme.value));
const terminalTextStyleSignature = computed(() => [
  terminalTextStrokeEnabled.value,
  terminalTextStrokeWidth.value,
  terminalTextStrokeColor.value,
  terminalTextShadowEnabled.value,
  terminalTextShadowOffsetX.value,
  terminalTextShadowOffsetY.value,
  terminalTextShadowBlur.value,
  terminalTextShadowColor.value,
  shouldUseTerminalAutomaticTextShadow.value,
].join('|'));
const originalTerminalFontSize = ref(currentTerminalFontSize.value);
const activeTerminalFontSize = ref(currentTerminalFontSize.value);
const zoomPopupVisible = ref(false);
const terminalZoomPercent = computed(() => calculateTerminalZoomPercent(
  activeTerminalFontSize.value,
  originalTerminalFontSize.value,
));
const isTerminalZoomAtOriginalSize = computed(() => isTerminalZoomReset(
  activeTerminalFontSize.value,
  originalTerminalFontSize.value,
));
  
const isTerminalDomReady = ref(false); 
 
// --- Settings Store ---
const settingsStore = useSettingsStore(); // +++ 实例化设置 store +++
const {
  autoCopyOnSelectBoolean,
  terminalScrollbackLimitNumber, 
  terminalEnableRightClickPasteBoolean, 
  terminalPerformanceModeBoolean,
} = storeToRefs(settingsStore); 

// 防抖函数
const debounce = (func: Function, delay: number) => {
  let timeoutId: number | null = null; // Use a local variable for the timeout ID
  return (...args: any[]) => {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
    timeoutId = window.setTimeout(() => {
      func(...args);
      timeoutId = null;
    }, delay);
  };
};

const isSameDimensions = (a: TerminalDimensions | null, b: TerminalDimensions | null) => (
  !!a && !!b && a.cols === b.cols && a.rows === b.rows
);

const isSamePixelSize = (a: TerminalPixelSize | null, b: TerminalPixelSize | null) => (
  !!a && !!b && Math.abs(a.width - b.width) < RESIZE_THRESHOLD && Math.abs(a.height - b.height) < RESIZE_THRESHOLD
);

const readTerminalPixelSize = (): TerminalPixelSize | null => {
  const element = terminalOuterWrapperRef.value ?? terminalRef.value;
  if (!element) return null;

  const width = element.clientWidth;
  const height = element.clientHeight;
  if (width <= 0 || height <= 0) return null;

  return { width, height };
};

const readCssPixelValue = (style: CSSStyleDeclaration, propertyName: string) => {
  const value = Number.parseFloat(style.getPropertyValue(propertyName));
  return Number.isFinite(value) ? value : 0;
};

const readTerminalCore = (): XtermInternalCore | null => {
  if (!terminal) return null;
  return (terminal as unknown as { _core?: XtermInternalCore })._core ?? null;
};

const readRenderedScrollbarWidth = () => {
  const terminalElement = terminal?.element;
  if (!terminalElement || terminal?.options.scrollback === 0) return 0;

  const viewport = terminalElement.querySelector<HTMLElement>('.xterm-viewport');
  if (!viewport) return 0;

  // CSS can hide the native scrollbar, so only reserve width absent from the rendered viewport.
  return Math.max(0, terminalElement.clientWidth - viewport.clientWidth);
};

const synchronizeTerminalHorizontalPadding = (dimensions: TerminalDimensions, metrics: TerminalFitMetrics) => {
  const terminalElement = terminal?.element;
  if (!terminalElement) return;

  // xterm 的选择坐标以渲染时的 padding 为基准。运行中改变 padding 会让
  // 画布视觉位置和鼠标命中网格短暂不同步，尤其在拖选历史输出时更明显。
  // 保持全局样式中的固定内边距，尺寸变化只通过 terminal.resize() 完成。
  terminalElement.style.removeProperty('--terminal-horizontal-padding');
};

const readTerminalDocument = () => terminalRef.value?.ownerDocument ?? document;
const readTerminalWindow = () => readTerminalDocument().defaultView ?? window;
const readTerminalClipboard = () => readTerminalWindow().navigator.clipboard;

const invalidateTerminalFitMetrics = () => {
  cachedFitMetrics = null;
};

const refreshTerminalFitMetrics = (): TerminalFitMetrics | null => {
  if (!terminal?.element) return null;

  const core = readTerminalCore();
  const cell = core?._renderService?.dimensions?.css?.cell;
  const cellWidth = Number(cell?.width ?? 0);
  const cellHeight = Number(cell?.height ?? 0);
  if (cellWidth <= 0 || cellHeight <= 0) return null;

  const terminalWindow = terminal.element.ownerDocument.defaultView ?? readTerminalWindow();
  const elementStyle = terminalWindow.getComputedStyle(terminal.element);
  const paddingHorizontal = readCssPixelValue(elementStyle, 'padding-left') + readCssPixelValue(elementStyle, 'padding-right');
  const paddingVertical = readCssPixelValue(elementStyle, 'padding-top') + readCssPixelValue(elementStyle, 'padding-bottom');
  const scrollbarWidth = readRenderedScrollbarWidth();

  cachedFitMetrics = {
    cellWidth,
    cellHeight,
    paddingHorizontal,
    paddingVertical,
    scrollbarWidth,
  };
  return cachedFitMetrics;
};

const proposeDimensionsFromCachedMetrics = (pixelSize: TerminalPixelSize, forceRefreshMetrics = false): TerminalDimensions | null => {
  const metrics = forceRefreshMetrics || !cachedFitMetrics ? refreshTerminalFitMetrics() : cachedFitMetrics;
  if (!metrics) return fitAddon?.proposeDimensions() ?? null;

  const availableWidth = Math.max(0, pixelSize.width - metrics.paddingHorizontal - metrics.scrollbarWidth);
  const availableHeight = Math.max(0, pixelSize.height - metrics.paddingVertical);
  const visibleCols = Math.max(2, Math.floor(availableWidth / metrics.cellWidth));

  return {
    cols: props.singleLineOutput ? Math.max(singleLineOutputCols, visibleCols) : visibleCols,
    rows: Math.max(1, Math.floor(availableHeight / metrics.cellHeight)),
  };
};

const scheduleTerminalSearchRefresh = () => {
  releaseSearchBuffer();
  terminalSearchPositionTerm = '';
  terminalSearchGeneration += 1;
  terminalSearchAbortController?.abort();
  terminalSearchAbortController = null;
  if (!terminalSearchTerm.value) return;
  if (terminalSearchRefreshTimer !== null) window.clearTimeout(terminalSearchRefreshTimer);
  terminalSearchRefreshTimer = window.setTimeout(() => { terminalSearchRefreshTimer = null; updateTerminalSearch(); }, 0);
};

const resizeTerminalToDimensions = (dimensions: TerminalDimensions) => {
  if (!terminal || isNaN(dimensions.cols) || isNaN(dimensions.rows)) return;

  terminal.resize(dimensions.cols, dimensions.rows);
  scheduleTerminalSearchRefresh();
};

const updateSingleLineContentWidth = () => {
  if (!props.singleLineOutput || !terminal || !terminalRef.value) {
    singleLineContentWidth.value = null;
    return;
  }

  const metrics = cachedFitMetrics ?? refreshTerminalFitMetrics();
  if (!metrics) return;

  const visibleWidth = terminalOuterWrapperRef.value?.clientWidth ?? terminalRef.value.clientWidth;
  const contentWidth = Math.ceil((terminal.cols * metrics.cellWidth) + metrics.paddingHorizontal + metrics.scrollbarWidth);
  singleLineContentWidth.value = `${Math.max(visibleWidth, contentWidth)}px`;
};

const clearPendingResizeEmit = () => {
  if (resizeEmitTimer !== null) {
    window.clearTimeout(resizeEmitTimer);
    resizeEmitTimer = null;
  }
  pendingResizeDimensions = null;
};

const emitResizeDimensions = (dimensions: TerminalDimensions, force = false) => {
  if (force) {
    clearPendingResizeEmit();
  }
  if (!props.isActive || (!force && isSameDimensions(lastEmittedDimensions, dimensions))) return;

  lastEmittedDimensions = { ...dimensions };
  emitWorkspaceEvent('terminal:resize', { sessionId: props.sessionId, dims: dimensions });
};

const scheduleResizeEmit = (dimensions: TerminalDimensions, force = false) => {
  clearPendingResizeEmit();
  pendingResizeDimensions = { ...dimensions };
  resizeEmitTimer = window.setTimeout(() => {
    if (pendingResizeDimensions) {
      emitResizeDimensions(pendingResizeDimensions, force);
    }
    pendingResizeDimensions = null;
    resizeEmitTimer = null;
  }, RESIZE_EMIT_DELAY);
};

const emitStabilizedResize = (size: TerminalPixelSize, force = false) => {
  if (!props.isActive || (!force && isSamePixelSize(lastStableSize, size))) return;

  lastStableSize = { ...size };
  emitWorkspaceEvent('terminal:stabilizedResize', {
    sessionId: props.sessionId,
    width: Math.round(size.width),
    height: Math.round(size.height),
  });
};

const scheduleStabilizedResize = (size: TerminalPixelSize) => {
  if (stabilizedResizeTimer !== null) {
    window.clearTimeout(stabilizedResizeTimer);
    stabilizedResizeTimer = null;
  }

  const nextSize = { ...size };
  stabilizedResizeTimer = window.setTimeout(() => {
    emitStabilizedResize(nextSize);
    stabilizedResizeTimer = null;
  }, STABILIZED_RESIZE_DELAY);
};

const fitTerminalToContainer = (options: { forceFit?: boolean; forceResizeEmit?: boolean; emitStabilizedNow?: boolean; pixelSize?: TerminalPixelSize } = {}) => {
  if (!terminal || !fitAddon || !terminalRef.value) return;

  const pixelSize = options.pixelSize ?? readTerminalPixelSize();
  if (!pixelSize) return;

  try {
    const proposedDimensions = proposeDimensionsFromCachedMetrics(pixelSize, !!options.forceFit);
    if (!proposedDimensions || proposedDimensions.cols <= 0 || proposedDimensions.rows <= 0) return;

    const nextDimensions = { cols: proposedDimensions.cols, rows: proposedDimensions.rows };
    const dimensionsChanged = !isSameDimensions(lastAppliedDimensions, nextDimensions)
      || terminal.cols !== nextDimensions.cols
      || terminal.rows !== nextDimensions.rows;

    // 借鉴 pretext 的热路径思路：resize 中先做纯尺寸计算，只有网格尺寸变化时才触发 xterm 重排。
    if (dimensionsChanged) {
      resizeTerminalToDimensions(nextDimensions);
    }

    const currentDimensions = { cols: terminal.cols, rows: terminal.rows };
    lastAppliedDimensions = { ...currentDimensions };
    if (cachedFitMetrics) {
      synchronizeTerminalHorizontalPadding(currentDimensions, cachedFitMetrics);
    }
    updateSingleLineContentWidth();

    if (dimensionsChanged || options.forceResizeEmit) {
      if (options.forceResizeEmit) {
        emitResizeDimensions(currentDimensions, true);
      } else {
        scheduleResizeEmit(currentDimensions);
      }
    }

    if (options.emitStabilizedNow) {
      emitStabilizedResize(pixelSize, true);
    } else {
      scheduleStabilizedResize(pixelSize);
    }
  } catch (error) {
    console.warn(`[Terminal ${props.sessionId}] fit failed:`, error);
  }
};

const scheduleTerminalFit = (options: { forceFit?: boolean; forceResizeEmit?: boolean; pixelSize?: TerminalPixelSize } = {}) => {
  if (resizeTransactionDepth > 0 && !options.forceFit && !options.forceResizeEmit) {
    hasDeferredFitDuringResize = true;
  }

  pendingFitOptions.forceFit = pendingFitOptions.forceFit || !!options.forceFit;
  pendingFitOptions.forceResizeEmit = pendingFitOptions.forceResizeEmit || !!options.forceResizeEmit;
  if (options.pixelSize) {
    pendingFitOptions.pixelSize = { ...options.pixelSize };
  }

  if (resizeAnimationFrameId !== null) return;

  resizeAnimationFrameWindow = readTerminalWindow();
  resizeAnimationFrameId = resizeAnimationFrameWindow.requestAnimationFrame(() => {
    resizeAnimationFrameId = null;
    resizeAnimationFrameWindow = null;
    const nextOptions = { ...pendingFitOptions };
    pendingFitOptions = { forceFit: false, forceResizeEmit: false };
    fitTerminalToContainer(nextOptions);
  });
};

const resolveCurrentSingleLineOutputCols = (startRow = 0): number | null => {
  if (!terminal) return null;
  const pixelSize = readTerminalPixelSize();
  const metrics = cachedFitMetrics ?? refreshTerminalFitMetrics();
  if (!pixelSize || !metrics) return null;
  const availableWidth = Math.max(0, pixelSize.width - metrics.paddingHorizontal - metrics.scrollbarWidth);
  const visibleCols = Math.max(2, Math.floor(availableWidth / metrics.cellWidth));
  return resolveTerminalSingleLineOutputCols({
    buffer: terminal.buffer.active,
    currentCols: terminal.cols,
    visibleCols,
    startRow,
  });
};

const scheduleSingleLineOutputGrowth = () => {
  if (!props.singleLineOutput || !terminal || singleLineOutputCols >= TERMINAL_SINGLE_LINE_MAX_COLS) return;
  if (singleLineGrowthAnimationFrameId !== null) return;

  const recentRowCount = Math.ceil(TERMINAL_SINGLE_LINE_MAX_COLS / Math.max(1, terminal.cols)) + 2;
  const startRow = Math.max(0, terminal.buffer.active.length - recentRowCount);
  if (!hasTerminalBufferWrappedLines(terminal.buffer.active, startRow)) return;

  singleLineGrowthAnimationFrameWindow = readTerminalWindow();
  singleLineGrowthAnimationFrameId = singleLineGrowthAnimationFrameWindow.requestAnimationFrame(() => {
    singleLineGrowthAnimationFrameId = null;
    singleLineGrowthAnimationFrameWindow = null;
    if (!props.singleLineOutput || !terminal) return;

    const nextCols = resolveCurrentSingleLineOutputCols(startRow);
    if (nextCols === null || nextCols <= singleLineOutputCols) return;
    singleLineOutputCols = nextCols;
    scheduleTerminalFit({ forceFit: true, forceResizeEmit: true });
  });
};

const handleObservedResize = (entries: ResizeObserverEntry[]) => {
  if (!props.isActive || !terminal || !terminalRef.value) return;

  const entry = entries[0];
  if (!entry) return;
  const size = { width: entry.contentRect.width, height: entry.contentRect.height };
  if (size.width <= 0 || size.height <= 0 || isSamePixelSize(lastObservedSize, size)) return;

  lastObservedSize = { ...size };
  scheduleTerminalFit({ pixelSize: size });
};

const syncTerminalResizeObserver = () => {
  const nextObservedElement = terminalOuterWrapperRef.value ?? terminalRef.value;
  if (!nextObservedElement) return;

  const nextResizeObserverWindow = readTerminalWindow();
  if (resizeObserver && observedElement === nextObservedElement && resizeObserverWindow === nextResizeObserverWindow) {
    return;
  }

  resizeObserver?.disconnect();
  observedElement = nextObservedElement;
  resizeObserverWindow = nextResizeObserverWindow;
  const ResizeObserverConstructor = readTerminalWindow().ResizeObserver ?? ResizeObserver;
  resizeObserver = new ResizeObserverConstructor(handleObservedResize);

  if (props.isActive) {
    resizeObserver.observe(observedElement);
  }
};

const handleExternalResizeRequest = () => {
  syncTerminalResizeObserver();
  if (props.isActive) {
    scheduleTerminalFit({ forceFit: true, forceResizeEmit: true });
  }
};

// 立即执行 Fit 并发送 Resize 的函数
const fitAndEmitResizeNow = (term: Terminal) => {
  if (!term || term !== terminal) return;
  fitTerminalToContainer({ forceFit: true, forceResizeEmit: true, emitStabilizedNow: true });
};

const ensureSearchAddonLoaded = (): SearchAddon | null => {
  if (!terminal) return null;
  if (!searchAddon) {
    // 限制可视装饰数量，避免大量重复日志命中时创建过多 DOM/Canvas 装饰。
    const addon = new SearchAddon({ highlightLimit: TERMINAL_SEARCH_HIGHLIGHT_LIMIT });
    terminal.loadAddon(addon);
    searchResultDisposable = addon.onDidChangeResults(({ resultIndex, resultCount }) => {
      if (searchBuffer) return; // The buffer scan owns the live count once started.
      terminalSearchResultCountLimited.value = false;
      // SearchAddon reports -1 once its decoration limit is reached. There is
      // still a valid first match; keep the counter user-facing instead of 0/N.
      terminalSearchResultIndex.value = resultIndex >= 0 ? resultIndex : resultCount > 0 ? 0 : -1;
      terminalSearchResultCount.value = resultCount;
    });
    searchAddon = addon;
  }
  return searchAddon;
};

const clearTerminalSearchActiveDecoration = () => {
  terminalSearchDecorations.splice(0).forEach(item => item.dispose());
};

const decorateTerminalSearchPosition = (position: TerminalBufferSearchResult['positions'][number]) => {
  if (!terminal) return;
  clearTerminalSearchActiveDecoration();
  const buffer = terminal.buffer.active;
  const cursorRow = buffer.baseY + buffer.cursorY;
  let row = position.row;
  let col = position.col;
  let remaining = position.length;
  while (remaining > 0) {
    const width = Math.min(remaining, terminal.cols - col);
    if (width <= 0) break;
    const marker = terminal.registerMarker(row - cursorRow);
    if (!marker) break;
    const decoration = terminal.registerDecoration({
      marker, x: col, width, backgroundColor: TERMINAL_SEARCH_ACTIVE_BACKGROUND, layer: 'top',
    });
    if (!decoration) {
      marker.dispose();
      break;
    }
    terminalSearchDecorations.push(decoration, marker);
    remaining -= width;
    row++;
    col = 0;
  }
};

let searchBuffer: ReturnType<typeof captureSearchBuffer> | undefined;
let pendingLiveNavigation: 'next' | 'previous' | undefined;
let searchIndex: TerminalBufferSearchResult['pageIndex'];
// Refresh counts after a quiet interval without moving the user's selection.
const liveSearchRefresh = createTerminalSearchScheduler<string>({
  onSearch(term) {
    if (!terminalSearchVisible.value || !term || term !== terminalSearchTerm.value || !searchBuffer?.changed()) return;
    if (terminalSearchRunning.value) {
      liveSearchRefresh.schedule(term);
      return;
    }
    if (pendingLiveNavigation) {
      const direction = pendingLiveNavigation;
      pendingLiveNavigation = undefined;
      void runTerminalSearch(term, direction);
    } else {
      releaseSearchBuffer();
      void updateTerminalSearchCount(term, ++terminalSearchGeneration);
    }
  },
});
function invalidateLiveCount() {
  terminalSearchResultCountExact.value = false;
  terminalSearchResultCountLimited.value = true;
  liveSearchRefresh.schedule(terminalSearchTerm.value);
}
function releaseSearchBuffer() {
  liveSearchRefresh.cancel();
  pendingLiveNavigation = undefined;
  searchBuffer?.dispose();
  searchBuffer = undefined;
  searchIndex = undefined;
}

const resetTerminalSearchResults = () => {
  releaseSearchBuffer();
  terminalSearchAbortController?.abort();
  terminalSearchAbortController = null;
  clearTerminalSearchActiveDecoration();
  terminalSearchRunning.value = false;
  terminalSearchPositions = [];
  terminalSearchPositionIndex = -1;
  terminalSearchPositionTerm = '';
  terminalSearchResultIndex.value = -1;
  terminalSearchResultCount.value = 0;
  terminalSearchResultCountLimited.value = false;
  terminalSearchResultCountExact.value = false;
};

const selectTerminalSearchPosition = (position: TerminalBufferSearchResult['positions'][number], probing = false) => {
  if (!terminal) return false;
  const row = searchBuffer?.liveRow(position.row) ?? position.row;
  if (row < 0 || (searchBuffer && !searchBuffer.valid())) {
    if (!probing) resetTerminalSearchResults();
    return false;
  }
  position = { ...position, row };
  if (!terminalRangeMatches(terminal, row, position.col, position.length, terminalSearchTerm.value, terminalSearchCaseSensitive.value)) {
    if (!probing) {
      terminal.clearSelection();
      resetTerminalSearchResults();
    }
    return false;
  }
  terminal.select(position.col, row, position.length);
  const searchScrollMargin = Math.min(3, Math.max(1, terminal.rows - 1));
  terminal.scrollToLine(Math.max(0, position.row - searchScrollMargin));
  decorateTerminalSearchPosition(position);
  return true;
};

const runLargeTerminalSearch = async (term: string, direction: 'next' | 'previous', generation: number, target = 0, anchor?: { row: number; col: number; direction: 'next' | 'previous' }): Promise<boolean> => {
  if (!terminal) return false;
  const controller = new AbortController();
  terminalSearchAbortController = controller;
  terminalSearchRunning.value = true;
  const pageOffset = Math.floor(target / TERMINAL_SEARCH_POSITION_LIMIT) * TERMINAL_SEARCH_POSITION_LIMIT;
  const snapshot = searchBuffer ??= captureSearchBuffer(terminal, invalidateLiveCount);
  let selectedIndex = -1;
  const result = await searchTerminalBuffer({
    getLine: snapshot.getLine,
    pageIndex: searchIndex,
    positionOffset: pageOffset,
    anchor: anchor ?? (direction === 'previous' ? { row: snapshot.lineCount, col: 0, direction } : undefined),
    candidateIndex: target,
    onCandidate(position, index) {
      if (controller.signal.aborted || generation !== terminalSearchGeneration) return false;
      if (!selectTerminalSearchPosition(position, true)) return false;
      selectedIndex = index;
      terminalSearchPositionTerm = term;
      terminalSearchResultIndex.value = index;
      return true;
    },
    cols: snapshot.cols,
    lineCount: snapshot.lineCount,
    term,
    caseSensitive: terminalSearchCaseSensitive.value,
    signal: controller.signal,
    onProgress: count => {
      if (!controller.signal.aborted && generation === terminalSearchGeneration) terminalSearchResultCount.value = count;
    },
  });
  if (generation !== terminalSearchGeneration || controller.signal.aborted || !terminal) return false;

  terminalSearchAbortController = null;
  terminalSearchRunning.value = false;
  if (snapshot.changed()) {
    if (selectedIndex < 0) pendingLiveNavigation = direction;
    invalidateLiveCount();
    return selectedIndex >= 0;
  }
  searchPageOffset = 0;
  searchIndex = result.pageIndex;
  terminalSearchPositions = result.positions;
  terminalSearchPositionTerm = term;
  terminalSearchResultCount.value = result.count;
  terminalSearchResultCountLimited.value = false;
  terminalSearchResultCountExact.value = true;
  if (selectedIndex >= 0) {
    searchPageOffset = pageOffset;
    terminalSearchPositionIndex = selectedIndex - pageOffset;
    return true;
  }
  if (result.anchorIndex !== undefined) {
    target = result.anchorIndex;
    direction = 'next';
    if (target >= result.positions.length) return runLargeTerminalSearch(term, direction, generation, target);
  }
  if (result.count > 0 && target >= result.count) {
    return runLargeTerminalSearch(term, 'next', generation, result.count - 1);
  }
  if (result.positions.length === 0) {
    terminalSearchPositionIndex = -1;
    terminalSearchResultIndex.value = -1;
    return false;
  }
  if (target === 0 && direction === 'previous' && result.truncated) {
    return runLargeTerminalSearch(term, direction, generation, result.count - 1);
  }
  searchPageOffset = pageOffset;
  terminalSearchPositionIndex = direction === 'previous' && target === 0 ? result.positions.length - 1 : target - pageOffset;
  terminalSearchResultIndex.value = searchPageOffset + terminalSearchPositionIndex;
  return selectTerminalSearchPosition(result.positions[terminalSearchPositionIndex]);
};

const updateTerminalSearchCount = async (term: string, generation: number) => {
  if (!terminal) return;
  const controller = new AbortController();
  terminalSearchAbortController = controller;
  terminalSearchRunning.value = true;
  const snapshot = searchBuffer ??= captureSearchBuffer(terminal, invalidateLiveCount);
  const selection = terminal.getSelectionPosition()?.start;
  const result = await searchTerminalBuffer({
    anchor: selection && { row: selection.y, col: selection.x, direction: 'current' },
    getLine: snapshot.getLine,
    pageIndex: searchIndex,
    cols: snapshot.cols,
    lineCount: snapshot.lineCount,
    term,
    caseSensitive: terminalSearchCaseSensitive.value,
    signal: controller.signal,
    onProgress: count => {
      if (!controller.signal.aborted && generation === terminalSearchGeneration) terminalSearchResultCount.value = count;
    },
  });
  if (generation !== terminalSearchGeneration || controller.signal.aborted || !terminal) return;
  terminalSearchAbortController = null;
  terminalSearchRunning.value = false;
  if (snapshot.changed()) { invalidateLiveCount(); return; }
  terminalSearchResultCount.value = result.count;
  terminalSearchResultCountLimited.value = false;
  terminalSearchResultCountExact.value = true;
  searchPageOffset = 0;
  searchIndex = result.pageIndex;
  terminalSearchPositions = result.positions;
  terminalSearchPositionTerm = term;
  terminalSearchPositionIndex = result.anchorIndex ?? -1;
  terminalSearchResultIndex.value = terminalSearchPositionIndex;
};

const runTerminalSearch = async (term: string, direction: 'next' | 'previous'): Promise<boolean> => {
  const addon = ensureSearchAddonLoaded();
  if (!addon || !terminal) return false;
  terminalSearchAbortController?.abort();
  terminalSearchAbortController = null;
  const decorateMatches = shouldDecorateTerminalSearch({
    bufferLineCount: terminal.buffer.active.length,
    cols: terminal.cols,
  });
  const generation = ++terminalSearchGeneration;
  const selection = (searchBuffer?.changed() || terminalSearchRunning.value || terminalSearchPositionIndex < 0) && terminalSearchPositionTerm === term
    ? terminal.getSelectionPosition()?.start : undefined;
  if (terminalSearchPositionTerm !== term || searchBuffer?.changed()) {
    releaseSearchBuffer();
    terminalSearchPositions = [];
  }
  if (!selection && terminalSearchPositionTerm === term && terminalSearchPositions.length > 0 && !terminalSearchRunning.value) {
    const total = terminalSearchResultCount.value;
    const target = (searchPageOffset + terminalSearchPositionIndex + (direction === 'next' ? 1 : -1) + total) % total;
    if (target < searchPageOffset || target >= searchPageOffset + terminalSearchPositions.length) {
      return runLargeTerminalSearch(term, 'next', generation, target);
    }
    terminalSearchPositionIndex = target - searchPageOffset;
    terminalSearchResultIndex.value = target;
    return selectTerminalSearchPosition(terminalSearchPositions[terminalSearchPositionIndex]);
  }
  if (!decorateMatches) {
    return runLargeTerminalSearch(term, direction, generation, 0,
      selection && { row: selection.y, col: selection.x, direction });
  }
  clearTerminalSearchActiveDecoration();
  if (lastTerminalSearchDecorated !== null && lastTerminalSearchDecorated !== decorateMatches) {
    addon.clearDecorations();
  }
  lastTerminalSearchDecorated = decorateMatches;
  const options = createTerminalSearchOptions(terminalSearchCaseSensitive.value, decorateMatches);
  const found = direction === 'next'
    ? addon.findNext(term, options)
    : addon.findPrevious(term, options);
  void updateTerminalSearchCount(term, generation);
  return found;
};

const runTerminalSearchNext = (term: string) => { void runTerminalSearch(term, 'next'); };

const terminalSearchScheduler = createTerminalSearchScheduler<string>({
  onSearch: runTerminalSearchNext,
});

const hideTerminalScrollbar = () => { if (terminalPointerInsideViewport) return; terminalScrollbarVisible.value = false; terminalScrollbarHideTimer = null; };
const showTerminalScrollbar = () => { terminalScrollbarVisible.value = true; if (terminalScrollbarHideTimer !== null) window.clearTimeout(terminalScrollbarHideTimer); if (!terminalPointerInsideViewport) terminalScrollbarHideTimer = window.setTimeout(hideTerminalScrollbar, 900); };
const handleTerminalViewportEnter = () => { terminalPointerInsideViewport = true; showTerminalScrollbar(); };
const handleTerminalViewportLeave = () => { terminalPointerInsideViewport = false; hideTerminalScrollbar(); };
const bindTerminalViewportInteractions = () => { const viewport = terminal?.element?.querySelector<HTMLElement>('.xterm-viewport'); if (!viewport || viewport === terminalViewportElement) return; terminalViewportElement = viewport; viewport.addEventListener('mouseenter', handleTerminalViewportEnter); viewport.addEventListener('mouseleave', handleTerminalViewportLeave); viewport.addEventListener('wheel', showTerminalScrollbar, { passive: true }); };
const unbindTerminalViewportInteractions = () => { terminalViewportElement?.removeEventListener('mouseenter', handleTerminalViewportEnter); terminalViewportElement?.removeEventListener('mouseleave', handleTerminalViewportLeave); terminalViewportElement?.removeEventListener('wheel', showTerminalScrollbar); terminalViewportElement = null; terminalPointerInsideViewport = false; if (terminalScrollbarHideTimer !== null) window.clearTimeout(terminalScrollbarHideTimer); terminalScrollbarHideTimer = null; terminalScrollbarVisible.value = false; };

const openTerminalSearch = () => {
  terminalSearchVisible.value = true;
  nextTick(() => terminalSearchInputRef.value?.focus());
};

const updateTerminalSearch = () => {
  if (!terminalSearchTerm.value) {
    terminalSearchScheduler.cancel();
    searchAddon?.clearDecorations();
    resetTerminalSearchResults();
    return;
  }
  releaseSearchBuffer();
  terminalSearchAbortController?.abort();
  clearTerminalSearchActiveDecoration();
  terminalSearchRunning.value = false;
  terminalSearchPositionTerm = '';
  terminalSearchPositions = [];
  terminalSearchPositionIndex = -1;
  terminalSearchResultIndex.value = -1;
  terminalSearchResultCount.value = 0;
  terminalSearchResultCountLimited.value = false;
  terminalSearchResultCountExact.value = false;
  terminalSearchScheduler.schedule(terminalSearchTerm.value);
};

const findTerminalSearchNext = () => {
  if (!terminalSearchTerm.value) return;
  terminalSearchScheduler.runNow(terminalSearchTerm.value);
};

const findTerminalSearchPrevious = () => {
  if (!terminalSearchTerm.value) return;
  terminalSearchScheduler.cancel();
  void runTerminalSearch(terminalSearchTerm.value, 'previous');
};

const toggleTerminalSearchCaseSensitive = () => {
  terminalSearchCaseSensitive.value = !terminalSearchCaseSensitive.value;
  if (!terminalSearchTerm.value) return;
  terminalSearchPositionTerm = '';
  terminalSearchPositions = [];
  terminalSearchPositionIndex = -1;
  terminalSearchResultCountExact.value = false;
  terminalSearchScheduler.runNow(terminalSearchTerm.value);
};

const closeTerminalSearch = () => {
  terminalSearchScheduler.cancel();
  terminalSearchTerm.value = '';
  terminalSearchVisible.value = false;
  searchAddon?.clearDecorations();
  lastTerminalSearchDecorated = null;
  resetTerminalSearchResults();
  nextTick(() => terminal?.focus());
};

const handleTerminalSearchKeydown = (event: KeyboardEvent) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeTerminalSearch();
    return;
  }
  if (event.key !== 'Enter') return;
  event.preventDefault();
  if (event.shiftKey) {
    findTerminalSearchPrevious();
    return;
  }
  findTerminalSearchNext();
};

const loadWebLinksAddonIfEnabled = () => {
  if (!terminal || terminalPerformanceModeBoolean.value || webLinksAddonDisposable) return;

  const addon = new WebLinksAddon();
  terminal.loadAddon(addon);
  webLinksAddonDisposable = addon;
};

const unloadWebLinksAddon = () => {
  if (!webLinksAddonDisposable) return;

  webLinksAddonDisposable.dispose();
  webLinksAddonDisposable = null;
};

const handleResizeTransaction = (payload: WorkspaceEventPayloads['ui:resizeTransaction']) => {
  if (payload.phase === 'start') {
    if (resizeTransactionSettleTimer !== null) {
      window.clearTimeout(resizeTransactionSettleTimer);
      resizeTransactionSettleTimer = null;
    }
    resizeTransactionDepth += 1;
    hasDeferredFitDuringResize = true;
    return;
  }

  if (payload.phase === 'live') {
    if (resizeTransactionDepth > 0 && props.isActive) {
      scheduleTerminalFit();
    }
    return;
  }

  resizeTransactionDepth = Math.max(0, resizeTransactionDepth - 1);
  if (resizeTransactionDepth > 0 || !hasDeferredFitDuringResize) return;

  hasDeferredFitDuringResize = false;
  resizeTransactionSettleTimer = window.setTimeout(() => {
    resizeTransactionSettleTimer = null;
    if (resizeTransactionDepth === 0 && props.isActive) {
      const deferredPixelSize = pendingFitOptions.pixelSize;
      pendingFitOptions = { forceFit: false, forceResizeEmit: false };
      fitTerminalToContainer({ forceFit: true, forceResizeEmit: true, emitStabilizedNow: true, pixelSize: deferredPixelSize });
    }
  }, RESIZE_TRANSACTION_SETTLE_DELAY);
};

const emitTerminalInput = (data: string) => {
  if (!data) return;

  if (props.terminalInputHandler) {
    props.terminalInputHandler(props.sessionId, data, true);
    return;
  }
  emitWorkspaceEvent('terminal:input', { sessionId: props.sessionId, data, batched: true });
};

//  Helper function to convert setting value to xterm scrollback value
const getScrollbackValue = (limit: number): number => {
  if (limit === 0) {
    if (terminalPerformanceModeBoolean.value) return 5000;
    return Infinity; // 0 means unlimited for xterm
  }
  return Math.max(0, limit); // Ensure non-negative, return the number otherwise
};

const clearZoomPopupHideTimer = () => {
  if (zoomPopupHideTimer !== null) {
    window.clearTimeout(zoomPopupHideTimer);
    zoomPopupHideTimer = null;
  }
};

const revealTerminalZoomPopup = () => {
  zoomPopupVisible.value = true;
  clearZoomPopupHideTimer();
  zoomPopupHideTimer = window.setTimeout(() => {
    zoomPopupVisible.value = false;
    zoomPopupHideTimer = null;
  }, TERMINAL_ZOOM_POPUP_HIDE_DELAY);
};

const hideTerminalZoomPopup = () => {
  clearZoomPopupHideTimer();
  zoomPopupVisible.value = false;
};

const readActiveTerminalFontSize = () => (
  terminal?.options.fontSize ?? activeTerminalFontSize.value ?? currentTerminalFontSize.value
);

const applyTerminalFontSize = (
  nextSize: number,
  options: { revealZoomPopup?: boolean } = {},
) => {
  if (!Number.isFinite(nextSize) || nextSize <= 0) return;

  const normalizedSize = Math.round(nextSize);
  const currentSize = readActiveTerminalFontSize();
  activeTerminalFontSize.value = normalizedSize;

  if (terminal && normalizedSize !== currentSize) {
    terminal.options.fontSize = normalizedSize;
    invalidateTerminalFitMetrics();
    fitAndEmitResizeNow(terminal);
  }

  if (options.revealZoomPopup) {
    revealTerminalZoomPopup();
  }
};

const resetTerminalZoom = () => {
  applyTerminalFontSize(originalTerminalFontSize.value, {
    revealZoomPopup: true,
  });
};

const handleTerminalWheel = (event: WheelEvent) => {
  if (!event.ctrlKey) return;

  event.preventDefault();
  event.stopPropagation();

  if (!terminal) return;

  const currentSize = readActiveTerminalFontSize();
  const { fontSize: nextSize } = resolveTerminalWheelZoomUpdate(currentSize, event.deltaY);

  if (nextSize !== currentSize) {
    debugLog(`[Terminal ${props.sessionId}] Font size changed via wheel: ${nextSize}`);
    applyTerminalFontSize(nextSize, {
      revealZoomPopup: true,
    });
    return;
  }

  revealTerminalZoomPopup();
};

// --- 右键粘贴功能 ---
const handleContextMenuPaste = async (event: MouseEvent) => {
  event.preventDefault(); // 阻止默认右键菜单
  event.stopPropagation();
  try {
    const text = await readTerminalClipboard()?.readText();
    if (text && terminal) {
      // 交给 xterm 保留括号粘贴保护，避免末尾换行被交互菜单当成输入。
      terminal.paste(text);
    }
  } catch (err) {
    console.error('[Terminal] Failed to paste via Right Click:', err);
  }
};

const addContextMenuListener = () => {
  if (terminalRef.value) {
    terminalRef.value.addEventListener('contextmenu', handleContextMenuPaste, { capture: true });
  }
};

const removeContextMenuListener = () => {
  if (terminalRef.value) {
    terminalRef.value.removeEventListener('contextmenu', handleContextMenuPaste, { capture: true });
  }
};

const terminalClipboardKeyDownHandler = async (event: KeyboardEvent) => {
  if (event.ctrlKey && !event.altKey && !event.shiftKey && event.code === 'KeyF') {
    event.preventDefault();
    event.stopPropagation();
    openTerminalSearch();
    return;
  }

  if (!event.ctrlKey || !event.shiftKey) return;

  // Ctrl+Shift+C copies the current xterm selection.
  if (event.code === 'KeyC') {
    event.preventDefault();
    event.stopPropagation();
    const selection = terminal?.getSelection();
    if (!selection) return;

    try {
      await readTerminalClipboard()?.writeText(selection);
      debugLog('[Terminal] Copied via Ctrl+Shift+C:', selection);
    } catch (err) {
      console.error('[Terminal] Failed to copy via Ctrl+Shift+C:', err);
    }
    return;
  }

  // Ctrl+Shift+V pastes clipboard text into the active terminal session.
  if (event.code === 'KeyV') {
    event.preventDefault();
    event.stopPropagation();
    try {
      const text = await readTerminalClipboard()?.readText();
      if (text) {
        // 与原生粘贴一致，由 xterm 处理换行和远端的括号粘贴模式。
        terminal?.paste(text);
      }
    } catch (err) {
      console.error('[Terminal] Failed to paste via Ctrl+Shift+V:', err);
    }
  }
};

const addTerminalClipboardKeydownListener = () => {
  removeTerminalClipboardKeydownListener();
  const nextTargets: HTMLElement[] = [];

  if (terminal?.textarea) {
    terminal.textarea.addEventListener('keydown', terminalClipboardKeyDownHandler, { capture: true });
    nextTargets.push(terminal.textarea);
  }
  if (terminalRef.value && terminalRef.value !== terminal?.textarea) {
    terminalRef.value.addEventListener('keydown', terminalClipboardKeyDownHandler, { capture: true });
    nextTargets.push(terminalRef.value);
  }

  terminalClipboardKeydownTargets = nextTargets;
};

const removeTerminalClipboardKeydownListener = () => {
  terminalClipboardKeydownTargets.forEach((target) => {
    target.removeEventListener('keydown', terminalClipboardKeyDownHandler, { capture: true });
  });
  terminalClipboardKeydownTargets = [];
};


// --- 移动端模式下通过双指放大缩小终端字号 ---
const getDistanceBetweenTouches = (touches: TouchList): number => {
  const touch1 = touches[0];
  const touch2 = touches[1];
  return Math.sqrt(
    Math.pow(touch2.clientX - touch1.clientX, 2) +
    Math.pow(touch2.clientY - touch1.clientY, 2)
  );
};

const handleTouchStart = (event: TouchEvent) => {
  if (event.touches.length === 2 && terminal) {
    event.preventDefault(); 
    initialPinchDistance = getDistanceBetweenTouches(event.touches);
    currentFontSizeOnPinchStart = readActiveTerminalFontSize();
  }
};

const handleTouchMove = (event: TouchEvent) => {
  if (event.touches.length === 2 && terminal && initialPinchDistance > 0) {
    event.preventDefault();
    const currentDistance = getDistanceBetweenTouches(event.touches);
    if (currentDistance > 0) {
      const scale = currentDistance / initialPinchDistance;
      let newSize = Math.round(currentFontSizeOnPinchStart * scale);
      newSize = clampTerminalFontSize(
        newSize,
        TERMINAL_ZOOM_MIN_FONT_SIZE,
        TERMINAL_TOUCH_ZOOM_MAX_FONT_SIZE,
      ); 

      const currentTerminalOptFontSize = readActiveTerminalFontSize();
      if (newSize !== currentTerminalOptFontSize) {
        applyTerminalFontSize(newSize, {
          revealZoomPopup: true,
        });
      }
    }
  }
};

const handleTouchEnd = (event: TouchEvent) => {
  if (event.touches.length < 2) {
    initialPinchDistance = 0; // Reset pinch distance
  }
};

// 初始化终端
onMounted(() => {
  subscribeToWorkspaceEvent('ui:resizeTransaction', handleResizeTransaction);

  // xterm 挂载到 terminalRef (内部容器)
  if (terminalRef.value) {
    terminal = new Terminal({
      cursorBlink: true,
      fontSize: currentTerminalFontSize.value, 
      fontFamily: currentTerminalFontFamily.value, // 使用 store 中的字体设置
      theme: effectiveTerminalTheme.value, // 使用 store 中的当前 xterm 主题 (now effectiveTerminalTheme)
      rows: 24, // 初始行数
      cols: 80, // 初始列数
      allowTransparency: !terminalPerformanceModeBoolean.value,
      disableStdin: false,
      convertEol: true,
      scrollback: getScrollbackValue(terminalScrollbackLimitNumber.value), //  Use setting from store
      scrollOnUserInput: true, // 输入时滚动到底部
      ...props.options, // 合并外部传入的选项
      // SearchAddon uses xterm decorations to render current and non-current matches.
      // Those decorations are exposed through xterm's proposed API.
      allowProposedApi: true,
    });
    const mountedFontSize = terminal.options.fontSize ?? currentTerminalFontSize.value;
    originalTerminalFontSize.value = mountedFontSize;
    activeTerminalFontSize.value = mountedFontSize;
    
    // 注意: 终端数据的解码已在useSshTerminal.ts中进行处理

    // 加载插件
    fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    loadWebLinksAddonIfEnabled();

    // 将终端附加到 DOM
    terminal.open(terminalRef.value);
    bindTerminalViewportInteractions();
    // terminal.open() 同步执行完毕后，可以认为 Xterm 已尝试附加到 DOM
    isTerminalDomReady.value = true; // +++ 直接在此处设置 DOM 准备就绪状态 +++
    debugLog(`[Terminal ${props.sessionId}] Xterm open() called, considering DOM ready for initial style checks.`);
 
    fitTerminalToContainer({ forceFit: true, forceResizeEmit: true, emitStabilizedNow: true }); // 触发初始 resize 事件
    singleLineOutputWriteDisposable = terminal.onWriteParsed(scheduleSingleLineOutputGrowth);

    // 监听用户输入
    terminal.onData((data) => {
      emitTerminalInput(data);
    });

    // 监听终端大小变化；弹出窗口迁移后必须在新的宿主窗口中重新创建 observer。
    if (terminalRef.value) {
        syncTerminalResizeObserver();
        terminalOuterWrapperRef.value?.addEventListener(TERMINAL_RESIZE_EVENT, handleExternalResizeRequest);
        debugLog(`[Terminal ${props.sessionId}] Initial observe.`);
    }


    // 监听 isActive prop 的变化
    watch(() => props.isActive, (newValue, oldValue) => {
        debugLog(`[Terminal ${props.sessionId}] isActive changed from ${oldValue} to ${newValue}`);
        if (resizeObserver && observedElement) {
            if (newValue) {
                // --- Become Active ---
                debugLog(`[Terminal ${props.sessionId}] Becoming active. Observing element and fitting.`);
                try {
                    syncTerminalResizeObserver();
                    resizeObserver?.observe(observedElement);
                } catch (e) {
                     console.warn(`[Terminal ${props.sessionId}] Error observing element:`, e);
                }
                // Perform fit after a delay to ensure visibility and layout stability
                nextTick(() => {
                    setTimeout(() => {
                        // 检查内部容器 terminalRef
                        if (props.isActive && terminal && terminalRef.value && terminalRef.value.offsetHeight > 0) {
                            scheduleTerminalFit({ forceFit: true, forceResizeEmit: true });
                            // Also ensure focus when becoming active
                            terminal.focus();
                        } else {
                            debugLog(`[Terminal ${props.sessionId}] Skipped delayed fit (inactive, destroyed, or not visible).`);
                        }
                    }, 50); // 50ms delay
                });
            } else {
                // --- Become Inactive ---
                debugLog(`[Terminal ${props.sessionId}] Becoming inactive. Unobserving element.`);
                // Stop observing
                try {
                    resizeObserver.unobserve(observedElement);
                } catch (e) {
                     console.warn(`[Terminal ${props.sessionId}] Error unobserving element:`, e);
                }
 
            }
        } else {
            console.warn(`[Terminal ${props.sessionId}] Cannot handle isActive change: resizeObserver or observedElement missing.`);
        }
    });

    watch(() => props.singleLineOutput, (singleLineOutput) => {
      if (!terminal) return;
      if (!singleLineOutput) {
        singleLineContentWidth.value = null;
        singleLineOutputCols = TERMINAL_SINGLE_LINE_MIN_COLS;
      }
      invalidateTerminalFitMetrics();
      nextTick(() => {
        if (props.singleLineOutput) {
          singleLineOutputCols = resolveCurrentSingleLineOutputCols() ?? TERMINAL_SINGLE_LINE_MIN_COLS;
        }
        fitTerminalToContainer({ forceFit: true, forceResizeEmit: true, emitStabilizedNow: true });
      });
    });



    // 处理传入的数据流 (如果提供了 stream prop)
    watch(() => props.stream, async (newStream) => {
      if (newStream) {
        const reader = newStream.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (terminal && value) {
              terminal.write(value); // 将流数据写入终端
              // 移除此处不必要的 fit() 调用
            }
          }
        } catch (error) {
          console.error('读取终端流时出错:', error);
        } finally {
          reader.releaseLock();
        }
      }
    }, { immediate: true }); // 立即执行一次 watch

    // 触发 ready 事件，搜索插件延迟到首次搜索时加载，降低终端初始化成本。
    if (terminal) {
        emitWorkspaceEvent('terminal:ready', { sessionId: props.sessionId, terminal: terminal });
    }

    // --- 监听并处理选中即复制 ---
    let currentSelection = ''; // 存储当前选区内容，避免重复复制空内容
    const handleSelectionChange = () => {
        if (terminal && autoCopyOnSelectBoolean.value) {
            const newSelection = terminal.getSelection();
            // 仅在选区内容发生变化且不为空时执行复制
            if (newSelection && newSelection !== currentSelection) {
                currentSelection = newSelection;
                const clipboard = readTerminalClipboard();
                if (!clipboard) return;
                clipboard.writeText(newSelection).then(() => {
                }).catch(err => {
                    console.error('[Terminal] 自动复制到剪贴板失败:', err);
                    // 可以在这里向用户显示一个短暂的错误提示
                });
            } else if (!newSelection) {
                // 如果新选区为空，重置 currentSelection
                currentSelection = '';
            }
        } else {
            // 如果设置关闭，也重置 currentSelection
            currentSelection = '';
        }
    };

    // 添加防抖以避免过于频繁地触发 handleSelectionChange
    const debouncedSelectionChange = debounce(handleSelectionChange, 50); // 50ms 防抖

    // 监听 xterm 的 selectionChange 事件
    selectionListenerDisposable = terminal.onSelectionChange(debouncedSelectionChange); // Assign to outer variable

    // 监听设置变化，如果关闭了自动复制，确保清除可能存在的旧选区状态
    watch(autoCopyOnSelectBoolean, (newValue) => {
        if (!newValue) {
            currentSelection = '';
        }
    });

    // --- 监听外观变化 ---
    watch(terminalThemeSignature, () => { // Changed from currentTerminalTheme
      if (terminal) {
        debugLog(`[Terminal ${props.sessionId}] 应用新终端主题 (effective)。`);
        // 直接修改 options 对象
        terminal.options.theme = effectiveTerminalTheme.value;
        // 修改选项后需要刷新终端才能生效
        try {
            // 刷新整个视口
            terminal.refresh(0, terminal.rows - 1);
            debugLog(`[Terminal ${props.sessionId}] 终端已刷新以应用新主题。`);
        } catch (e) {
            console.warn(`[Terminal ${props.sessionId}] 刷新终端以应用主题时出错:`, e);
        }
      }
    });
    watch(currentTerminalFontFamily, (newFontFamily) => {
        if (terminal) {
            debugLog(`[Terminal ${props.sessionId}] 应用新终端字体: ${newFontFamily}`);
            terminal.options.fontFamily = newFontFamily;
            invalidateTerminalFitMetrics();
            // 字体变化可能影响尺寸，重新 fit
            fitAndEmitResizeNow(terminal);
        }
    });

    // 监听字体大小变化
    watch(currentTerminalFontSize, (newSize) => {
        if (terminal) {
            debugLog(`[Terminal ${props.sessionId}] 应用新终端字体大小: ${newSize}`);
            originalTerminalFontSize.value = newSize;
            hideTerminalZoomPopup();
            applyTerminalFontSize(newSize);
        }
    });

    watch(terminalScrollbackLimitNumber, (newLimit) => {
        if (terminal) {
            debugLog(`[Terminal ${props.sessionId}] 应用新终端滚动缓冲行数: ${newLimit}`);
            terminal.options.scrollback = getScrollbackValue(newLimit);
            invalidateTerminalFitMetrics();
            scheduleTerminalFit({ forceFit: true, forceResizeEmit: true });
        }
    });

    watch(terminalPerformanceModeBoolean, (enabled) => {
      if (!terminal) return;
      terminal.options.allowTransparency = !enabled;
      terminal.options.scrollback = getScrollbackValue(terminalScrollbackLimitNumber.value);
      if (enabled) {
        unloadWebLinksAddon();
      } else {
        loadWebLinksAddonIfEnabled();
      }
      invalidateTerminalFitMetrics();
      scheduleTerminalFit({ forceFit: true, forceResizeEmit: true });
      nextTick(() => {
        applyTerminalTextStyles();
      });
    });

    // 聚焦终端 (添加 null check)
    if (terminal) {
        terminal.focus();
    }

    // --- 添加 Ctrl+Shift+C/V 复制粘贴 ---
    addTerminalClipboardKeydownListener();

    // 根据初始设置添加监听器
    if (terminalEnableRightClickPasteBoolean.value) {
      addContextMenuListener();
    }

    // 监听设置变化
    watch(terminalEnableRightClickPasteBoolean, (newValue) => {
      if (newValue) {
        addContextMenuListener();
      } else {
        removeContextMenuListener();
      }
    });


    // 鼠标滚轮缩放功能添加到内部容器 terminalRef
    if (terminalRef.value) {
      terminalRef.value.addEventListener('wheel', showTerminalScrollbar, { capture: true, passive: true });
      terminalRef.value.addEventListener('wheel', handleTerminalWheel, { passive: false });
    }

    // Add touch listeners for pinch zoom on mobile
    if (isMobile.value && terminalRef.value && terminal) {
      debugLog(`[Terminal ${props.sessionId}] Adding touch listeners for mobile pinch zoom.`);
      terminalRef.value.addEventListener('touchstart', handleTouchStart, { passive: false });
      terminalRef.value.addEventListener('touchmove', handleTouchMove, { passive: false });
      terminalRef.value.addEventListener('touchend', handleTouchEnd, { passive: false });
      terminalRef.value.addEventListener('touchcancel', handleTouchEnd, { passive: false }); // Also handle cancel
    }


  }
});

// 组件卸载前清理资源
onBeforeUnmount(() => {
  releaseSearchBuffer();
  terminalSearchScheduler.cancel();
  searchResultDisposable?.dispose();
  searchResultDisposable = null;
  singleLineOutputWriteDisposable?.dispose();
  singleLineOutputWriteDisposable = null;
  unsubscribeFromWorkspaceEvent('ui:resizeTransaction', handleResizeTransaction);
  terminalOuterWrapperRef.value?.removeEventListener(TERMINAL_RESIZE_EVENT, handleExternalResizeRequest);

  if (resizeAnimationFrameId !== null) {
    (resizeAnimationFrameWindow ?? readTerminalWindow()).cancelAnimationFrame(resizeAnimationFrameId);
    resizeAnimationFrameId = null;
    resizeAnimationFrameWindow = null;
  }
  if (singleLineGrowthAnimationFrameId !== null) {
    (singleLineGrowthAnimationFrameWindow ?? readTerminalWindow()).cancelAnimationFrame(singleLineGrowthAnimationFrameId);
    singleLineGrowthAnimationFrameId = null;
    singleLineGrowthAnimationFrameWindow = null;
  }
  clearPendingResizeEmit();
  if (stabilizedResizeTimer !== null) {
    window.clearTimeout(stabilizedResizeTimer);
    stabilizedResizeTimer = null;
  }
  if (resizeTransactionSettleTimer !== null) {
    window.clearTimeout(resizeTransactionSettleTimer);
    resizeTransactionSettleTimer = null;
  }
  clearZoomPopupHideTimer();
  pendingResizeDimensions = null;

  // Ensure observer is cleaned up
  if (resizeObserver && observedElement) {
      try {
          resizeObserver.unobserve(observedElement);
          debugLog(`[Terminal ${props.sessionId}] Unobserved on unmount.`);
      } catch (e) {
          console.warn(`[Terminal ${props.sessionId}] Error unobserving on unmount:`, e);
      }
      resizeObserver.disconnect(); // Fully disconnect observer
      debugLog(`[Terminal ${props.sessionId}] ResizeObserver disconnected.`);
  }
  resizeObserver = null;
  resizeObserverWindow = null;
  observedElement = null;

  if (terminal) {
    debugLog(`[Terminal ${props.sessionId}] Disposing terminal instance.`);
    unloadWebLinksAddon();
    terminal.dispose();
    terminal = null;
  }

  // 在卸载前清理选择监听器
  if (selectionListenerDisposable) {
      selectionListenerDisposable.dispose();
  }

  
    // 确保在卸载时移除右键监听器
    removeContextMenuListener();
    removeTerminalClipboardKeydownListener();

    if (terminalRef.value) {
      terminalRef.value.removeEventListener('wheel', showTerminalScrollbar, { capture: true });
      terminalRef.value.removeEventListener('wheel', handleTerminalWheel);
    }

    // Remove touch listeners on unmount
    if (isMobile.value && terminalRef.value) {
        debugLog(`[Terminal ${props.sessionId}] Removing touch listeners.`);
        terminalRef.value.removeEventListener('touchstart', handleTouchStart);
        terminalRef.value.removeEventListener('touchmove', handleTouchMove);
        terminalRef.value.removeEventListener('touchend', handleTouchEnd);
        terminalRef.value.removeEventListener('touchcancel', handleTouchEnd);
    }



  });
// 暴露 write 方法给父组件 (可选)
const write = (data: string | Uint8Array) => {
    terminal?.write(data);
};

// +++  clear 方法 +++
const clear = () => {
  terminal?.clear();
};

defineExpose({ write, clear }); // 暴露 clear 方法


// --- 文字描边和阴影 ---
const applyTerminalTextStyles = () => {
  if (terminalRef.value && terminal?.element) {
    const hostElement = terminalRef.value; // .terminal-inner-container

    // 清理类名
    hostElement.classList.remove('has-text-stroke', 'has-text-shadow', 'has-auto-text-shadow');

    // 文字描边
    if (!terminalPerformanceModeBoolean.value && terminalTextStrokeEnabled.value) {
      hostElement.classList.add('has-text-stroke');
      hostElement.style.setProperty('--terminal-stroke-width', `${terminalTextStrokeWidth.value}px`);
      hostElement.style.setProperty('--terminal-stroke-color', terminalTextStrokeColor.value);
    } else {
      hostElement.style.removeProperty('--terminal-stroke-width');
      hostElement.style.removeProperty('--terminal-stroke-color');
    }

    // 文字阴影
    if (!terminalPerformanceModeBoolean.value && terminalTextShadowEnabled.value) {
      hostElement.classList.add('has-text-shadow');
      const shadowValue = `${terminalTextShadowOffsetX.value}px ${terminalTextShadowOffsetY.value}px ${terminalTextShadowBlur.value}px ${terminalTextShadowColor.value}`;
      hostElement.style.setProperty('--terminal-shadow', shadowValue);
    } else {
      hostElement.style.removeProperty('--terminal-shadow');
      if (!terminalPerformanceModeBoolean.value && shouldUseTerminalAutomaticTextShadow.value) {
        hostElement.classList.add('has-auto-text-shadow');
      }
    }
  }
};

// 监听文字描边和阴影设置的变化
watch(terminalTextStyleSignature, () => {
  // 这个 watch 现在主要负责响应运行时的更改
  // 初始加载由下面的 watchEffect 处理
  if (isTerminalDomReady.value && initialAppearanceDataLoaded.value) {
    nextTick(() => {
      applyTerminalTextStyles();
    });
  }
});
 // watchEffect 用于处理初始样式应用 +++
watchEffect(() => {
  if (isTerminalDomReady.value && initialAppearanceDataLoaded.value && terminalRef.value && terminal?.element) {
    debugLog(`[Terminal ${props.sessionId}] Initial style application: DOM ready and appearance data loaded. Applying text styles.`);
    nextTick(() => {
      applyTerminalTextStyles();
    });
  }
});

const terminalInnerStyle = computed(() => (
  props.singleLineOutput && singleLineContentWidth.value
    ? { width: singleLineContentWidth.value, minWidth: '100%' }
    : undefined
));
 
</script>

<template>
  <div
    ref="terminalOuterWrapperRef"
    :class="['terminal-outer-wrapper', { 'single-line-output': props.singleLineOutput }]"
    :data-terminal-session-id="props.sessionId"
  >
    <!-- xterm 实际挂载点 -->
    <div
      ref="terminalRef"
      :class="['terminal-inner-container', { 'single-line-output': props.singleLineOutput, 'scrollbar-visible': terminalScrollbarVisible }]"
      :style="terminalInnerStyle"
    ></div>
    <form
      v-if="terminalSearchVisible"
      class="terminal-search-popover"
      role="search"
      @submit.prevent="findTerminalSearchNext"
      @pointerdown.stop
    >
      <input
        ref="terminalSearchInputRef"
        v-model="terminalSearchTerm"
        type="search"
        :aria-label="t('terminal.search.inputLabel', '终端内搜索')"
        :placeholder="t('terminal.search.placeholder', '搜索终端内容')"
        @input="updateTerminalSearch"
        @keydown="handleTerminalSearchKeydown"
      />
      <span
        class="terminal-search-results"
        aria-live="polite"
        :aria-label="t('terminal.search.resultCount', { current: terminalSearchResultCurrent, total: terminalSearchResultTotal })"
      >{{ terminalSearchResultLabel }}</span>
      <button
        type="button"
        class="terminal-search-case-toggle"
        :class="{ 'is-active': terminalSearchCaseSensitive }"
        :aria-label="terminalSearchCaseSensitiveLabel"
        :aria-pressed="terminalSearchCaseSensitive"
        :title="terminalSearchCaseSensitiveLabel"
        @click="toggleTerminalSearchCaseSensitive"
      >Aa</button>
      <button type="button" :aria-label="t('terminal.search.previous', '上一个匹配项')" :title="t('terminal.search.previous', '上一个匹配项')" @click="findTerminalSearchPrevious">
        <i class="fas fa-chevron-up" aria-hidden="true"></i>
      </button>
      <button type="submit" :aria-label="t('terminal.search.next', '下一个匹配项')" :title="t('terminal.search.next', '下一个匹配项')">
        <i class="fas fa-chevron-down" aria-hidden="true"></i>
      </button>
      <button type="button" :aria-label="t('terminal.search.close', '关闭搜索')" :title="t('terminal.search.close', '关闭搜索')" @click="closeTerminalSearch">
        <i class="fas fa-times" aria-hidden="true"></i>
      </button>
    </form>
    <Transition name="terminal-zoom-popover">
      <div
        v-if="zoomPopupVisible"
        :class="['terminal-zoom-popover', { 'terminal-zoom-popover--below-search': terminalSearchVisible }]"
        role="status"
        aria-live="polite"
        @pointerdown.stop
        @click.stop
        @wheel.stop.prevent
      >
        <span class="terminal-zoom-popover__value">{{ terminalZoomPercent }}%</span>
        <button
          type="button"
          class="terminal-zoom-popover__reset"
          :disabled="isTerminalZoomAtOriginalSize"
          title="还原原始比例"
          @click.stop="resetTerminalZoom"
        >
          还原
        </button>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.terminal-outer-wrapper {
  width: 100%;
  height: 100%;
  overflow: hidden;
  position: relative;
  contain: layout paint size;
}

.terminal-outer-wrapper.single-line-output {
  overflow-x: auto;
  overflow-y: hidden;
}

.terminal-inner-container {
  width: 100%;
  height: 100%;
  overflow: hidden;
  contain: layout paint size;
  /* position: relative;  移除了 position relative */
  /* z-index 调整或移除，因为背景层不再在此组件内 */
}

.terminal-inner-container :deep(.xterm) {
  width: 100%;
  height: 100%;
}

/* 固定滚动条轨道宽度，显隐时不改变 xterm 网格坐标，避免鼠标选区漂移。 */
.terminal-inner-container :deep(.xterm-viewport) { scrollbar-width: thin; scrollbar-color: transparent transparent; -ms-overflow-style: auto; }
.terminal-inner-container :deep(.xterm-viewport)::-webkit-scrollbar { width: 8px; height: 8px; }
.terminal-inner-container :deep(.xterm-viewport)::-webkit-scrollbar-thumb { border-radius: 8px; background: transparent; }
.terminal-inner-container.scrollbar-visible :deep(.xterm-viewport) { scrollbar-color: color-mix(in srgb, var(--text-color) 42%, transparent) transparent; }
.terminal-inner-container.scrollbar-visible :deep(.xterm-viewport)::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--text-color) 42%, transparent); }

.terminal-inner-container.single-line-output {
  min-width: 100%;
  overflow-x: visible;
  overflow-y: hidden;
}

.terminal-inner-container.single-line-output :deep(.xterm),
.terminal-inner-container.single-line-output :deep(.xterm-screen),
.terminal-inner-container.single-line-output :deep(.xterm-helpers) {
  min-width: 100%;
}

.terminal-inner-container.single-line-output :deep(.xterm-viewport) {
  overflow-x: hidden !important;
}

.terminal-zoom-popover {
  position: absolute;
  top: 10px;
  right: 10px;
  z-index: 30;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  max-width: min(220px, calc(100% - 20px));
  padding: 5px 6px 5px 10px;
  border: 1px solid color-mix(in srgb, var(--border-color) 82%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--header-bg-color) 98%, var(--app-bg-color));
  color: var(--text-color);
  box-shadow: 0 10px 26px rgb(0 0 0 / 24%);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 12px;
  line-height: 1;
  user-select: none;
  pointer-events: auto;
}

.terminal-zoom-popover--below-search {
  top: 54px;
}

.terminal-search-popover {
  position: absolute;
  top: 10px;
  right: 10px;
  z-index: 31;
  display: flex;
  align-items: center;
  gap: 4px;
  width: min(28rem, calc(100% - 20px));
  padding: 5px;
  border: 1px solid color-mix(in srgb, var(--border-color) 82%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--header-bg-color) 98%, var(--app-bg-color));
  box-shadow: 0 10px 26px rgb(0 0 0 / 24%);
}

.terminal-search-popover input {
  min-width: 0;
  flex: 1;
  height: 26px;
  padding: 0 8px;
  border: 1px solid color-mix(in srgb, var(--border-color) 78%, transparent);
  border-radius: 6px;
  background: color-mix(in srgb, var(--app-bg-color) 88%, var(--header-bg-color));
  color: var(--text-color);
}

.terminal-search-popover button {
  display: grid;
  width: 26px;
  height: 26px;
  padding: 0;
  place-items: center;
  border: 1px solid color-mix(in srgb, var(--border-color) 78%, transparent);
  border-radius: 6px;
  background: color-mix(in srgb, var(--app-bg-color) 88%, var(--header-bg-color));
  color: var(--text-color);
}

.terminal-search-results {
  min-width: 4ch;
  color: var(--muted-text-color, var(--text-color));
  font-size: 0.78rem;
  font-variant-numeric: tabular-nums;
  text-align: center;
  white-space: nowrap;
}

.terminal-search-popover button.is-active {
  border-color: var(--link-active-color);
  background: color-mix(in srgb, var(--link-active-color) 24%, var(--app-bg-color));
  color: var(--link-active-color);
}

.terminal-search-popover button:focus-visible {
  outline: 2px solid var(--link-active-color);
  outline-offset: 2px;
}

.terminal-zoom-popover__value {
  min-width: 4ch;
  font-variant-numeric: tabular-nums;
  font-weight: 700;
  text-align: right;
  white-space: nowrap;
}

.terminal-zoom-popover__reset {
  flex: 0 0 auto;
  min-width: 42px;
  max-width: 64px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid color-mix(in srgb, var(--border-color) 78%, transparent);
  border-radius: 6px;
  background: color-mix(in srgb, var(--app-bg-color) 88%, var(--header-bg-color));
  color: var(--text-color);
  font: inherit;
  font-weight: 600;
  line-height: 22px;
  text-align: center;
  white-space: nowrap;
  cursor: pointer;
}

.terminal-zoom-popover__reset:hover:not(:disabled),
.terminal-zoom-popover__reset:focus-visible:not(:disabled) {
  border-color: color-mix(in srgb, var(--button-bg-color) 55%, var(--border-color));
  background: color-mix(in srgb, var(--button-bg-color) 14%, var(--app-bg-color));
  outline: none;
}

.terminal-zoom-popover__reset:disabled {
  cursor: default;
  opacity: 0.45;
}

.terminal-zoom-popover-enter-active,
.terminal-zoom-popover-leave-active {
  transition: opacity 140ms ease, transform 140ms ease;
}

.terminal-zoom-popover-enter-from,
.terminal-zoom-popover-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

@media (prefers-reduced-motion: reduce) {
  .terminal-zoom-popover-enter-active,
  .terminal-zoom-popover-leave-active {
    transition-duration: 0.01ms;
  }
}

/* 文字描边和阴影样式 */
.terminal-inner-container.has-text-stroke :deep(.xterm-rows span),
.terminal-inner-container.has-text-stroke :deep(.xterm-rows div > span), /* 更具体地针对嵌套 span */
.terminal-inner-container.has-text-stroke :deep(.xterm-rows div) { /* 针对直接包含文本的 div */
  -webkit-text-stroke-width: var(--terminal-stroke-width);
  -webkit-text-stroke-color: var(--terminal-stroke-color);
  text-stroke-width: var(--terminal-stroke-width);
  text-stroke-color: var(--terminal-stroke-color);
  /* 确保描边在填充之下，这样填充色仍然可见 */
  paint-order: stroke fill;
  -webkit-paint-order: stroke fill; /* 兼容 WebKit */
}

.terminal-inner-container.has-text-shadow :deep(.xterm-rows span),
.terminal-inner-container.has-text-shadow :deep(.xterm-rows div > span),
.terminal-inner-container.has-text-shadow :deep(.xterm-rows div) {
  text-shadow: var(--terminal-shadow);
}

.terminal-inner-container.has-auto-text-shadow :deep(.xterm-rows span),
.terminal-inner-container.has-auto-text-shadow :deep(.xterm-rows div > span),
.terminal-inner-container.has-auto-text-shadow :deep(.xterm-rows div) {
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.95), 0 0 4px rgba(0, 0, 0, 0.9);
}

/*
  移除以下样式，因为它依赖于本组件内部管理的 .has-terminal-background 类，
  该逻辑已移至 LayoutRenderer.vue
*/
</style>

