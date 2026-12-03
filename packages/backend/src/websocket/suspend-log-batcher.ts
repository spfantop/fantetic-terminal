import { StringDecoder } from 'node:string_decoder';
import { temporaryLogStorageService } from '../ssh-suspend/temporary-log-storage.service';
import { createLogger } from '../logging/logger';

const logger = createLogger('SuspendLogBatcher');
const batchers = new Map<string, SuspendLogBatcher>();

interface SuspendLogBatcher {
    storage: Pick<typeof temporaryLogStorageService, 'writeToLog'>;
    stdout: StringDecoder;
    stderr: StringDecoder;
    pending: string[];
    bytes: number;
    timer?: NodeJS.Timeout;
    writes: Promise<void>;
    failure?: { error: unknown };
}

export function createSuspendLogBatcher(path: string, storage: SuspendLogBatcher['storage'] = temporaryLogStorageService): SuspendLogBatcher {
    const existing = batchers.get(path);
    if (existing) return existing;
    const batcher: SuspendLogBatcher = {
        storage, stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8'),
        pending: [], bytes: 0, writes: Promise.resolve(),
    };
    batchers.set(path, batcher);
    return batcher;
}

export function appendSuspendLogBatch(path: string, data: Buffer, stream: 'stdout' | 'stderr' = 'stdout'): void {
    const batcher = createSuspendLogBatcher(path);
    const text = batcher[stream].write(data);
    if (!text) return;
    batcher.pending.push(stream === 'stderr' ? '[STDERR] ' + text : text);
    batcher.bytes += Buffer.byteLength(text);
    if (batcher.bytes >= 256 * 1024) {
        void flushSuspendLogBatcher(path);
    } else if (!batcher.timer) {
        batcher.timer = setTimeout(() => void flushSuspendLogBatcher(path), 64);
    }
}

export async function flushSuspendLogBatcher(path: string, reportFailure = false): Promise<void> {
    const batcher = batchers.get(path);
    if (!batcher) return;
    clearTimeout(batcher.timer);
    batcher.timer = undefined;
    if (batcher.pending.length) {
        const text = batcher.pending.join('');
        batcher.pending = [];
        batcher.bytes = 0;
        batcher.writes = batcher.writes.then(async () => {
            try {
                await batcher.storage.writeToLog(path, text);
                batcher.failure = undefined;
            } catch (error) {
                // 连续故障只记录一次，保留后续批次的写入机会。
                if (!batcher.failure) logger.error('写入挂起日志失败', { error });
                batcher.failure = { error };
            }
        });
    }
    await batcher.writes;
    if (reportFailure && batcher.failure) throw batcher.failure.error;
}

export async function finishSuspendLogBatcher(path: string): Promise<void> {
    const batcher = batchers.get(path);
    if (!batcher) return;
    const stdout = batcher.stdout.end();
    const stderr = batcher.stderr.end();
    if (stdout) batcher.pending.push(stdout);
    if (stderr) batcher.pending.push('[STDERR] ' + stderr);
    const flushed = flushSuspendLogBatcher(path);
    await flushed;
    if (batchers.get(path) === batcher) batchers.delete(path);
}
