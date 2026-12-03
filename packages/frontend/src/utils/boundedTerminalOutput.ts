export interface BoundedQueueOptions<T> {
  maxBytes: number;
  measure: (value: T) => number;
}

export interface BoundedQueueAppendResult {
  pendingBytes: number;
  droppedBytes: number;
  accepted: boolean;
}

/**
 * 保留最新输出并丢弃最早输出，避免消费者落后时队列无限增长。
 * 单个条目超过上限时直接拒绝，避免保留不完整的 Base64 或 VT 序列。
 */
export function appendToBoundedQueue<T>(
  queue: T[],
  value: T,
  pendingBytes: number,
  options: BoundedQueueOptions<T>,
): BoundedQueueAppendResult {
  const valueBytes = Math.max(0, options.measure(value));
  let nextPendingBytes = Math.max(0, pendingBytes);
  let droppedBytes = 0;

  if (valueBytes > options.maxBytes) {
    droppedBytes = nextPendingBytes + valueBytes;
    queue.length = 0;
    return { pendingBytes: 0, droppedBytes, accepted: false };
  }

  while (queue.length > 0 && nextPendingBytes + valueBytes > options.maxBytes) {
    const dropped = queue.shift();
    if (dropped === undefined) break;
    const droppedSize = Math.max(0, options.measure(dropped));
    nextPendingBytes = Math.max(0, nextPendingBytes - droppedSize);
    droppedBytes += droppedSize;
  }

  queue.push(value);
  nextPendingBytes += valueBytes;
  return { pendingBytes: nextPendingBytes, droppedBytes, accepted: true };
}

const OUTPUT_QUEUE_CHUNK_BYTES = 16 * 1024;

export function forEachTerminalOutputChunk(
  data: string | Uint8Array,
  enqueue: (chunk: string | Uint8Array) => void,
): void {
  if (!data.length) return;
  for (let offset = 0; offset < data.length; offset += OUTPUT_QUEUE_CHUNK_BYTES) {
    const end = Math.min(data.length, offset + OUTPUT_QUEUE_CHUNK_BYTES);
    if (typeof data === 'string') {
      enqueue(data.slice(offset, end));
      continue;
    }
    const part = offset === 0 && end === data.length ? data : data.subarray(offset, end);
    // Avoid retaining a large backing store when earlier chunks leave the bounded queue.
    enqueue(data.buffer.byteLength > Math.max(256, part.length * 2) ? new Uint8Array(part) : part);
  }
}
