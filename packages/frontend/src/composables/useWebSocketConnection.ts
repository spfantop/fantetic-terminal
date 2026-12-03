import { readOpenSshErrorKey } from '../utils/openSshErrors';
import { ref, shallowRef, shallowReadonly, computed, readonly } from 'vue';
import type { SshAuthChallenge } from '@fantetic-terminal/contracts';
import { readSshAuthChallenge } from '../websocket/ssh-auth-challenge';
import { useI18n } from 'vue-i18n'; // +++ Add import for useI18n +++
import type {
    LatencyPingMessage,
    LatencyPongMessage,
    SshOutputServerMessage,
} from '@fantetic-terminal/contracts';
// 从 websocket.types.ts 导入并重新导出 ConnectionStatus
import type { ConnectionStatus as WsConnectionStatusType, MessagePayload, WebSocketMessage, MessageHandler } from '../types/websocket.types';
import { debugLog } from './useDebugLog';
import {
    MAX_WEBSOCKET_RECONNECT_ATTEMPTS,
    resolveWebSocketReconnectDelayMs,
} from '../utils/webSocketReconnectPolicy';
import { decodeServerMessageFrame } from '../websocket/decode-server-message';

// 导出类型别名，以便其他模块可以使用
export type WsConnectionStatus = WsConnectionStatusType;
export type SshOutputHandler = (payload: string | Uint8Array, encoding: 'binary' | 'base64' | undefined, message?: WebSocketMessage) => void;

/**
 * 创建并管理单个 WebSocket 连接实例。
 * 每个实例对应一个会话 (Session)。
 *
 * @param {string} sessionId - 此 WebSocket 连接关联的会话 ID (用于日志记录)。
 * @param {string} dbConnectionId - 此 WebSocket 连接关联的数据库连接 ID (用于后端识别)。
 * @param {Function} t - i18n 翻译函数，从父组件传入
 * @param {object} [options] - 可选参数对象
 * @param {boolean} [options.isResumeFlow=false] - 指示此连接是否用于 SSH 恢复流程
 * @returns 一个包含状态和方法的 WebSocket 连接管理器对象。
 */
export function createWebSocketConnectionManager(
    sessionId: string,
    dbConnectionId: string,
    t: ReturnType<typeof useI18n>['t'],
    options?: { isResumeFlow?: boolean; getIsMarkedForSuspend?: () => boolean; protocol?: 'ssh' | 'telnet'; engine?: 'openssh' }
) {
    // --- Instance State ---
    // 每个实例拥有独立的 WebSocket 对象、状态和消息处理器
    const ws = shallowRef<WebSocket | null>(null); // WebSocket 实例
    const nativeTerminalReady = ref(false);
    const authChallenge = shallowRef<SshAuthChallenge | null>(null);
    const isResumeFlow = options?.isResumeFlow ?? false; // 获取恢复流程标志
    const connectionProtocol = options?.protocol ?? 'ssh';
    const connectionStatus = ref<WsConnectionStatus>('disconnected'); // 连接状态 (使用导出的类型)
    const statusMessage = ref<string>(''); // 状态描述文本
    const isSftpReady = ref<boolean>(false); // SFTP 是否就绪
    const connectionDiagnostics = ref({
        openedAt: 0,
        lastMessageAt: 0,
        lastCloseCode: 0,
        reconnectAttempts: 0,
        sentSshInputFrames: 0,
        queuedSshInputFrames: 0,
        sendFailureCount: 0,
        lastBufferedAmount: 0,
        lastLatencyMs: 0,
        maxLatencyMs: 0,
        missedLatencyProbeCount: 0,
        latencySamples: [] as number[],
    });
    const messageHandlers = new Map<string, Set<MessageHandler>>(); // 此实例的消息处理器注册表
    const sshOutputHandlers = new Set<SshOutputHandler>();
    const instanceSessionId = sessionId; // 保存会话 ID 用于日志
    const instanceDbConnectionId = dbConnectionId; // 保存数据库连接 ID
    const getIsMarkedForSuspend = options?.getIsMarkedForSuspend; // +++ 获取回调函数 +++
    let reconnectAttempts = 0; // 重连尝试次数
    const maxReconnectAttempts = MAX_WEBSOCKET_RECONNECT_ATTEMPTS;
    let reconnectTimeoutId: ReturnType<typeof setTimeout> | null = null; // 重连定时器 ID
    let activeConnectionGeneration = 0;
    let lastUrl = ''; // 保存上次连接的 URL
    let intentionalDisconnect = false; // 标记是否为用户主动断开
    const pendingSshInputBuffer: string[] = [];
    let pendingSshInputSessionId = '';
    let pendingSshInputCharCount = 0;
    let sshInputFlushTimer: ReturnType<typeof setTimeout> | null = null;
    const SSH_INPUT_BUFFERED_AMOUNT_LIMIT = 256 * 1024;
    const SSH_INPUT_FRAME_CHARS = 16 * 1024;
    const SSH_INPUT_PENDING_CHAR_LIMIT = 8 * 1024 * 1024;
    const SSH_INPUT_FLUSH_DELAY = 4;
    const SSH_INPUT_BACKPRESSURE_FLUSH_DELAY = 16;
    const APP_LATENCY_PROBE_INTERVAL_MS = 15000;
    const APP_LATENCY_PROBE_TIMEOUT_MS = 10000;
    const APP_LATENCY_SAMPLE_LIMIT = 20;
    let appLatencyProbeTimer: ReturnType<typeof setInterval> | null = null;
    let appLatencyProbeTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let activeLatencyProbeId = '';
    let activeLatencyProbeSentAt = 0;

    const isCurrentConnection = (socket: WebSocket, generation: number) => (
        ws.value === socket && activeConnectionGeneration === generation
    );

    const describeFrame = (rawData: unknown) => {
        if (typeof rawData === 'string') return { dataType: 'text', charLength: rawData.length };
        if (rawData instanceof ArrayBuffer) return { dataType: 'binary', byteLength: rawData.byteLength };
        if (ArrayBuffer.isView(rawData)) return { dataType: 'binary', byteLength: rawData.byteLength };
        return { dataType: typeof rawData, byteLength: 0 };
    };

    /**
     * 安全地获取状态文本的辅助函数
     * @param {string} statusKey - i18n 键名 (例如 'connectingWs')
     * @param {Record<string, unknown>} [params] - i18n 插值参数
     * @returns {string} 翻译后的文本或键名本身 (如果翻译失败)
     */
    const getStatusText = (statusKey: string, params?: Record<string, unknown>): string => {
        try {
            const translated = t(`workspace.status.${statusKey}`, params || {});
            return translated === `workspace.status.${statusKey}` ? statusKey : translated;
        } catch (e) {
            console.warn(`[WebSocket ${instanceSessionId}] i18n 错误 (键: workspace.status.${statusKey}):`, e);
            return statusKey;
        }
    };

    /**
     * 将收到的消息分发给已注册的处理器
     * @param {string} type - 消息类型
     * @param {MessagePayload} payload - 消息负载
     * @param {WebSocketMessage} fullMessage - 完整的消息对象
     */
    const dispatchSshOutputMessage = (message: SshOutputServerMessage) => {
        connectionDiagnostics.value.lastMessageAt = Date.now();
        if (sshOutputHandlers.size > 0) {
            sshOutputHandlers.forEach(handler => {
                try {
                    handler(message.payload, message.encoding);
                } catch (e) {
                    console.error(`[WebSocket ${instanceSessionId}] SSH 输出处理器错误:`, e);
                }
            });
        }

        const genericHandlers = messageHandlers.get('ssh:output');
        if (!genericHandlers?.size) return;

        const fullMessage: WebSocketMessage = {
            type: 'ssh:output',
            payload: message.payload,
            encoding: message.encoding,
        };
        genericHandlers.forEach(handler => {
            try {
                handler(message.payload, fullMessage);
            } catch (e) {
                console.error(`[WebSocket ${instanceSessionId}] 消息处理器错误 (类型: "ssh:output"):`, e);
            }
        });
    };

    const dispatchMessage = (type: string, payload: MessagePayload, fullMessage: WebSocketMessage) => {
        if (messageHandlers.has(type)) {
            messageHandlers.get(type)?.forEach(handler => {
                try {
                    handler(payload, fullMessage);
                } catch (e) {
                    console.error(`[WebSocket ${instanceSessionId}] 消息处理器错误 (类型: "${type}"):`, e);
                }
            });
        }
    };

    const SSH_INPUT_BINARY_HEADER = new Uint8Array([0x53, 0x53, 0x48, 0x49]); // SSHI
    const SSH_INPUT_BINARY_HEADER_LENGTH = SSH_INPUT_BINARY_HEADER.length;
    const SSH_INPUT_ASCII_FRAME_CACHE: Uint8Array[] = Array.from({ length: 128 }, (_, code) => {
        const frame = new Uint8Array(SSH_INPUT_BINARY_HEADER_LENGTH + 1);
        frame.set(SSH_INPUT_BINARY_HEADER, 0);
        frame[SSH_INPUT_BINARY_HEADER_LENGTH] = code;
        return frame;
    });
    const textEncoder = new TextEncoder();
    const clearActiveLatencyProbe = () => {
        activeLatencyProbeId = '';
        activeLatencyProbeSentAt = 0;
        if (appLatencyProbeTimeoutTimer !== null) {
            clearTimeout(appLatencyProbeTimeoutTimer);
            appLatencyProbeTimeoutTimer = null;
        }
    };

    const stopAppLatencyProbe = () => {
        if (appLatencyProbeTimer !== null) {
            clearInterval(appLatencyProbeTimer);
            appLatencyProbeTimer = null;
        }
        clearActiveLatencyProbe();
    };

    const recordLatencySample = (latencyMs: number) => {
        const normalizedLatency = Math.max(0, Math.round(latencyMs));
        connectionDiagnostics.value.lastLatencyMs = normalizedLatency;
        connectionDiagnostics.value.maxLatencyMs = Math.max(connectionDiagnostics.value.maxLatencyMs, normalizedLatency);
        connectionDiagnostics.value.latencySamples.push(normalizedLatency);
        if (connectionDiagnostics.value.latencySamples.length > APP_LATENCY_SAMPLE_LIMIT) {
            connectionDiagnostics.value.latencySamples.splice(0, connectionDiagnostics.value.latencySamples.length - APP_LATENCY_SAMPLE_LIMIT);
        }
    };

    const sendAppLatencyProbe = () => {
        const currentWs = ws.value;
        if (!currentWs || currentWs.readyState !== WebSocket.OPEN) return;

        if (activeLatencyProbeId) {
            connectionDiagnostics.value.missedLatencyProbeCount += 1;
        }

        activeLatencyProbeId = `${instanceSessionId}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
        activeLatencyProbeSentAt = Date.now();
        connectionDiagnostics.value.lastBufferedAmount = currentWs.bufferedAmount;

        try {
            const pingMessage: LatencyPingMessage = {
                type: 'client:ping',
                payload: {
                    id: activeLatencyProbeId,
                    sentAt: activeLatencyProbeSentAt,
                    sessionId: instanceSessionId,
                },
            };
            currentWs.send(JSON.stringify(pingMessage));
        } catch (error) {
            connectionDiagnostics.value.sendFailureCount += 1;
            console.error(`[WebSocket ${instanceSessionId}] 发送应用层延迟探针失败:`, error);
            clearActiveLatencyProbe();
            return;
        }

        if (appLatencyProbeTimeoutTimer !== null) clearTimeout(appLatencyProbeTimeoutTimer);
        appLatencyProbeTimeoutTimer = setTimeout(() => {
            if (!activeLatencyProbeId) return;
            connectionDiagnostics.value.missedLatencyProbeCount += 1;
            clearActiveLatencyProbe();
        }, APP_LATENCY_PROBE_TIMEOUT_MS);
    };

    const startAppLatencyProbe = () => {
        stopAppLatencyProbe();
        sendAppLatencyProbe();
        appLatencyProbeTimer = setInterval(sendAppLatencyProbe, APP_LATENCY_PROBE_INTERVAL_MS);
    };

    const handleAppLatencyPong = (payload: LatencyPongMessage['payload']) => {
        if (activeLatencyProbeId && payload.id !== activeLatencyProbeId) return;
        recordLatencySample(Date.now() - payload.sentAt);
        clearActiveLatencyProbe();
    };

    /**
     * 安排 WebSocket 重连尝试
     */
    const scheduleReconnect = () => {
        if (intentionalDisconnect || options?.engine === 'openssh') {
            return; // 如果是主动断开，则不重连
        }

        // +++ 检查是否标记为待挂起 +++
        if (getIsMarkedForSuspend && getIsMarkedForSuspend()) {
            statusMessage.value = getStatusText('markedForSuspendNoReconnect'); // 可以为此添加新的i18n文本
            connectionStatus.value = 'disconnected'; // 保持断开状态或设为特定状态
            return;
        }

        if (reconnectAttempts >= maxReconnectAttempts) {
            statusMessage.value = getStatusText('reconnectFailed');
            connectionStatus.value = 'error'; // 标记为错误状态
            return;
        }

        reconnectAttempts++;
        connectionDiagnostics.value.reconnectAttempts = reconnectAttempts;
        const delay = resolveWebSocketReconnectDelayMs(reconnectAttempts);
        statusMessage.value = getStatusText('reconnecting', { attempt: reconnectAttempts, delay: delay / 1000 });
        connectionStatus.value = 'connecting'; // 更新状态为正在连接

        if (reconnectTimeoutId) clearTimeout(reconnectTimeoutId); // 清除旧的定时器

        reconnectTimeoutId = setTimeout(() => {
            if (!intentionalDisconnect && lastUrl) { // 再次检查是否主动断开
                connect(lastUrl);
            }
        }, delay);
    };

    /**
     * 建立 WebSocket 连接
     * @param {string} url - WebSocket 服务器 URL
     */
    const connect = (url: string) => {
        lastUrl = url; // 保存 URL 以便重连
        intentionalDisconnect = false; // 重置主动断开标记
        if (reconnectTimeoutId) {
            clearTimeout(reconnectTimeoutId); // 清除可能存在的重连定时器
            reconnectTimeoutId = null;
        }

        // --- 修改后的检查逻辑 ---
        // 只有当 ws 实例存在，且其状态为 OPEN 或 CONNECTING，
        // 并且我们自己维护的状态也是 connected 或 connecting 时，才阻止连接。
        if (ws.value &&
            (ws.value.readyState === WebSocket.OPEN || ws.value.readyState === WebSocket.CONNECTING) &&
            (connectionStatus.value === 'connected' || connectionStatus.value === 'connecting' || nativeTerminalReady.value)
           ) {
            console.warn(`[WebSocket ${instanceSessionId}] 连接已打开或正在连接中 (readyState: ${ws.value.readyState}, status: ${connectionStatus.value})。 阻止重复连接。`);
            return;
        }

        // 处理状态不一致或旧连接未完全关闭的情况
        if (ws.value && (ws.value.readyState === WebSocket.OPEN || ws.value.readyState === WebSocket.CONNECTING)) {
             // readyState 是 OPEN/CONNECTING 但 connectionStatus 是 disconnected/error
             console.warn(`[WebSocket ${instanceSessionId}] 检测到状态不一致 (readyState: ${ws.value.readyState}, status: ${connectionStatus.value})。尝试关闭旧连接并继续...`);
             // 临时标记为主动断开，防止 onclose 触发 scheduleReconnect
             const oldWs = ws.value; // 保存旧 ws 引用
             const previousIntentionalDisconnect = intentionalDisconnect;
             intentionalDisconnect = true;
             // 在关闭前移除监听器，防止旧的 onclose 干扰
             if (oldWs) {
                 debugLog(`[WebSocket ${instanceSessionId}] 移除旧连接的事件监听器...`);
                 oldWs.onopen = null;
                 oldWs.onmessage = null;
                 oldWs.onerror = null;
                 oldWs.onclose = null; // 阻止旧的 onclose 干扰
                 debugLog(`[WebSocket ${instanceSessionId}] 关闭旧连接 (强制)...`);
                 oldWs.close(1000, '状态不一致，强制重连');
             }
             clearPendingSshInput();
             stopAppLatencyProbe();
             ws.value = null; // 清理 shallowRef 中的引用
             intentionalDisconnect = previousIntentionalDisconnect; // 恢复标记
             debugLog(`[WebSocket ${instanceSessionId}] 旧连接处理完毕。`);
        } else if (ws.value && ws.value.readyState === WebSocket.CLOSING) {
             debugLog(`[WebSocket ${instanceSessionId}] 检测到旧连接正在关闭 (readyState: ${ws.value.readyState})。清理引用并继续创建新连接...`);
             clearPendingSshInput();
             stopAppLatencyProbe();
             ws.value = null; // 清理引用，让后续逻辑创建新的
        }
        // 如果 ws.value 存在且 readyState 是 CLOSED，它应该已经在 onclose 中被设为 null

        statusMessage.value = getStatusText('connectingWs', { url });
        connectionStatus.value = 'connecting'; // 确保状态设置为 connecting
        isSftpReady.value = false; // 重置 SFTP 状态

        try {
            // --- 根据页面协议调整 WebSocket URL ---
            let secureUrl = url;
            if (window.location.protocol === 'https:') {
                secureUrl = url.replace(/^ws:/, 'wss:');
                debugLog(`[WebSocket ${instanceSessionId}] HTTPS detected, upgrading WebSocket URL to: ${secureUrl}`);
            } else {
                 debugLog(`[WebSocket ${instanceSessionId}] HTTP detected, using WebSocket URL: ${secureUrl}`);
            }
            // --- 使用调整后的 URL ---
            const currentSocket = new WebSocket(secureUrl);
            let nativeSessionId: string | undefined;
            const connectionGeneration = ++activeConnectionGeneration;
            ws.value = currentSocket;
            currentSocket.binaryType = 'arraybuffer';

            currentSocket.onopen = () => {
                if (!isCurrentConnection(currentSocket, connectionGeneration)) return;
                connectionDiagnostics.value.openedAt = Date.now();
                connectionDiagnostics.value.lastLatencyMs = 0;
                connectionDiagnostics.value.maxLatencyMs = 0;
                connectionDiagnostics.value.missedLatencyProbeCount = 0;
                connectionDiagnostics.value.latencySamples = [];
                statusMessage.value = getStatusText('wsConnected');
                startAppLatencyProbe();
                // 状态保持 'connecting' 直到收到 ssh:connected
                if (!isResumeFlow) {
                    // 对于普通连接，发送 ssh:connect 并等待 ssh:connected 来更新状态
                    sendMessage({
                        type: `${connectionProtocol}:connect`,
                        payload: {
                            connectionId: instanceDbConnectionId,
                            ...(options?.engine === 'openssh' ? { engine: 'openssh' } : {}),
                            frontendSessionId: instanceSessionId,
                            clientCapabilities: { sshBinaryOutput: true, sshBinaryInput: connectionProtocol === 'ssh' },
                        },
                    });
                } else {
                    // 对于恢复流程，WebSocket 打开即表示连接基础已建立
                    // 后续的 SSH_SUSPEND_RESUME_REQUEST 会完成会话的恢复
                    connectionStatus.value = 'connected';
                }
                dispatchMessage('internal:opened', {}, { type: 'internal:opened' }); // 触发内部打开事件
            };

            currentSocket.onmessage = (event: MessageEvent) => {
                if (!isCurrentConnection(currentSocket, connectionGeneration)) return;
                const rawData = event.data;
                try {
                    connectionDiagnostics.value.lastMessageAt = Date.now();
                    const decodedMessage = decodeServerMessageFrame(rawData);
                    if (decodedMessage.kind === 'ssh-output') {
                        dispatchSshOutputMessage(decodedMessage.message);
                        return;
                    }
                    const message = decodedMessage.message;
                    if (message.type === 'ssh:authenticated') {
                        const payload = message.payload;
                        if (nativeSessionId && connectionStatus.value === 'terminal-ready' && payload
                            && typeof payload === 'object' && 'sessionId' in payload && payload.sessionId === nativeSessionId
                            && 'connectionId' in payload && String(payload.connectionId) === instanceDbConnectionId) {
                            connectionStatus.value = 'native-authenticated';
                            statusMessage.value = t('dashboard.sessionStatus.connected');
                        }
                        return;
                    }
                    if (message.type === 'ssh:terminal-ready' && nativeSessionId) return;
                    if (message.type === 'ssh:terminal-ready' && options?.engine === 'openssh'
                        && message.payload && typeof message.payload === 'object'
                        && 'connectionId' in message.payload && String(message.payload.connectionId) === instanceDbConnectionId
                        && 'sessionId' in message.payload && typeof message.payload.sessionId === 'string') {
                        nativeSessionId = message.payload.sessionId;
                        nativeTerminalReady.value = true;
                        connectionStatus.value = 'terminal-ready';
                        statusMessage.value = t('sshAuth.nativeReady');
                    }
                    if (message.type === 'ssh:auth-prompt') {
                        authChallenge.value = readSshAuthChallenge(message.payload);
                        if (!authChallenge.value) disconnect();
                        return;
                    }
                    if (decodedMessage.kind === 'latency-pong') {
                        handleAppLatencyPong(decodedMessage.message.payload);
                    }

                    // --- 更新此实例的连接状态 ---
                    if (decodedMessage.kind === 'terminal-connected') {
                        authChallenge.value = null;
                        nativeTerminalReady.value = false;
                        reconnectAttempts = 0;
                        connectionDiagnostics.value.reconnectAttempts = 0;
                        serverSupportsSshBinaryInput = decodedMessage.message.payload.serverCapabilities.sshBinaryInput;
                        if (connectionStatus.value !== 'connected') {
                            connectionStatus.value = 'connected';
                            statusMessage.value = getStatusText('connected');
                        }
                    } else if (decodedMessage.kind === 'legacy' && (message.type === 'ssh:disconnected' || message.type === 'telnet:disconnected')) {
                        nativeTerminalReady.value = false;
                        if (connectionStatus.value !== 'disconnected') {
                            connectionStatus.value = 'disconnected';
                            statusMessage.value = getStatusText('disconnected', { reason: message.payload || '未知原因' });
                            isSftpReady.value = false; // SSH 断开，SFTP 也应不可用
                        }
                    } else if (decodedMessage.kind === 'legacy' && (message.type === 'ssh:error' || message.type === 'telnet:error' || message.type === 'error')) {
                        authChallenge.value = null;
                        nativeTerminalReady.value = false;
                        if (connectionStatus.value === 'connecting') intentionalDisconnect = true;
                        if (connectionStatus.value !== 'disconnected' && connectionStatus.value !== 'error') {
                            connectionStatus.value = 'error';
                            const rawError = message.payload;
                            const nativeErrorKey = readOpenSshErrorKey(rawError);
                            const errorMsg = nativeErrorKey ? t(nativeErrorKey) : rawError && typeof rawError === 'object' && 'message' in rawError
                                ? String(rawError.message)
                                : String(rawError || '未知错误');
                            statusMessage.value = getStatusText('error', { message: errorMsg });
                            isSftpReady.value = false;
                        }
                    } else if (decodedMessage.kind === 'legacy' && message.type === 'sftp_ready') {
                        debugLog(`[WebSocket ${instanceSessionId}] SFTP 会话已就绪。`);
                        isSftpReady.value = true;
                    }
                    // --- 状态更新结束 ---

                    // 分发消息给此实例的处理器
                    dispatchMessage(message.type, message.payload, message as WebSocketMessage);

                } catch (e) {
                    console.error(`[WebSocket ${instanceSessionId}] 处理消息时出错:`, e, describeFrame(rawData));
                    dispatchMessage('internal:raw', rawData, { type: 'internal:raw' });
                }
            };

            currentSocket.onerror = (event) => {
                if (!isCurrentConnection(currentSocket, connectionGeneration)) return;
                authChallenge.value = null;
                nativeTerminalReady.value = false;
                if (connectionStatus.value !== 'disconnected' && connectionStatus.value !== 'error') { // Don't override if already explicitly disconnected
                    connectionStatus.value = 'error';
                    statusMessage.value = getStatusText('wsError');
                } else {
                }
                dispatchMessage('internal:error', event, { type: 'internal:error' });
                isSftpReady.value = false;
            };

            currentSocket.onclose = (event) => {
                if (!isCurrentConnection(currentSocket, connectionGeneration)) return;
                authChallenge.value = null;
                nativeTerminalReady.value = false;
                connectionDiagnostics.value.lastCloseCode = event.code;
                // 只有在非错误状态下才更新为 disconnected
                if (connectionStatus.value !== 'error' && connectionStatus.value !== 'disconnected') { // Avoid redundant sets or overriding 'error'
                    connectionStatus.value = 'disconnected';
                    // 如果不是主动断开，显示尝试重连的消息
                    if (!intentionalDisconnect && event.code !== 1000) { // 1000 is normal closure
                         statusMessage.value = getStatusText('wsClosedWillRetry', { code: event.code });
                    } else {
                         statusMessage.value = getStatusText('wsClosed', { code: event.code });
                    }
                }
                dispatchMessage('internal:closed', { code: event.code, reason: event.reason }, { type: 'internal:closed' });
                isSftpReady.value = false;
                clearPendingSshInput();
                stopAppLatencyProbe();
                ws.value = null; // 清理实例引用

                // 如果不是主动断开 (code 1000)，尝试重连
                if (!intentionalDisconnect && event.code !== 1000) { // 1000 is normal closure
                    scheduleReconnect();
                }
            };
        } catch (err) {
             connectionStatus.value = 'error';
             statusMessage.value = getStatusText('wsError');
             isSftpReady.value = false;
             clearPendingSshInput();
             stopAppLatencyProbe();
             ws.value = null;
             scheduleReconnect();
        }
    };

    /**
     * 手动断开此 WebSocket 连接
     */
    const disconnect = () => {
        authChallenge.value = null;
        nativeTerminalReady.value = false;
        intentionalDisconnect = true; // 标记为主动断开
        activeConnectionGeneration += 1;
        if (reconnectTimeoutId) {
            clearTimeout(reconnectTimeoutId); // 清除重连定时器
            reconnectTimeoutId = null;
        }
        stopAppLatencyProbe();
        if (ws.value) {
            if (connectionStatus.value !== 'disconnected') {
                 connectionStatus.value = 'disconnected';
                 statusMessage.value = getStatusText('disconnected', { reason: '手动断开' });
            }
             ws.value.close(1000, '客户端主动断开'); // 使用标准代码和原因
             clearPendingSshInput();
             ws.value = null;
             isSftpReady.value = false;
             // 手动断开时可以考虑清除处理器，取决于是否需要重连逻辑
             // messageHandlers.clear();
        }
    };

    const JSON_STRING_ESCAPE_PATTERN = /[\\"\u0000-\u001f]/;

    const escapeJsonString = (value: string) => {
        if (!JSON_STRING_ESCAPE_PATTERN.test(value)) return value;

        return value
            .replace(/\\/g, '\\\\')
            .replace(/"/g, '\\"')
            .replace(/\u0008/g, '\\b')
            .replace(/\f/g, '\\f')
            .replace(/\n/g, '\\n')
            .replace(/\r/g, '\\r')
            .replace(/\t/g, '\\t')
            .replace(/[\u0000-\u001f]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
    };

    const hasOnlyFields = (target: Record<string, unknown>, allowedFieldSet: Set<string>) => {
        for (const key in target) {
            if (!allowedFieldSet.has(key)) return false;
        }
        return true;
    };

    const sshInputMessageFieldSet = new Set(['type', 'sessionId', 'payload']);
    const sshInputPayloadFieldSet = new Set(['data']);

    let serverSupportsSshBinaryInput = false;
    let cachedSshInputPrefixSessionId = '';
    let cachedSshInputPrefix = '';
    const SSH_INPUT_DATA_SUFFIX = '"}}';

    const getSshInputPrefix = (targetSessionId: string) => {
        if (targetSessionId !== cachedSshInputPrefixSessionId) {
            cachedSshInputPrefixSessionId = targetSessionId;
            cachedSshInputPrefix = `{"type":"ssh:input","sessionId":"${escapeJsonString(targetSessionId)}","payload":{"data":"`;
        }
        return cachedSshInputPrefix;
    };

    const serializeSshInputMessage = (targetSessionId: string, data: string) =>
        `${getSshInputPrefix(targetSessionId)}${escapeJsonString(data)}${SSH_INPUT_DATA_SUFFIX}`;

    const serializeAsciiSshInputBinaryMessage = (data: string): Uint8Array | null => {
        for (let i = 0; i < data.length; i += 1) {
            if (data.charCodeAt(i) > 0x7f) return null;
        }

        const frame = new Uint8Array(SSH_INPUT_BINARY_HEADER_LENGTH + data.length);
        frame.set(SSH_INPUT_BINARY_HEADER, 0);
        for (let i = 0; i < data.length; i += 1) {
            frame[SSH_INPUT_BINARY_HEADER_LENGTH + i] = data.charCodeAt(i);
        }
        return frame;
    };

    const serializeSshInputBinaryMessage = (data: string): Uint8Array => {
        if (data.length === 1) {
            const code = data.charCodeAt(0);
            if (code < SSH_INPUT_ASCII_FRAME_CACHE.length) return SSH_INPUT_ASCII_FRAME_CACHE[code];
        }

        const asciiFrame = serializeAsciiSshInputBinaryMessage(data);
        if (asciiFrame) return asciiFrame;

        const frame = new Uint8Array(SSH_INPUT_BINARY_HEADER_LENGTH + data.length * 3);
        frame.set(SSH_INPUT_BINARY_HEADER, 0);
        const { written = 0 } = textEncoder.encodeInto(data, frame.subarray(SSH_INPUT_BINARY_HEADER_LENGTH));
        return frame.subarray(0, SSH_INPUT_BINARY_HEADER_LENGTH + written);
    };

    const sendSshInputFrame = (currentWs: WebSocket, targetSessionId: string, data: string) => {
        if (serverSupportsSshBinaryInput) {
            currentWs.send(serializeSshInputBinaryMessage(data));
            return;
        }

        currentWs.send(serializeSshInputMessage(targetSessionId, data));
    };

    const notifyInputRejected = () => dispatchMessage('ssh:input-rejected', {}, { type: 'ssh:input-rejected' });

    const clearPendingSshInput = () => {
        if (pendingSshInputCharCount) notifyInputRejected();
        if (sshInputFlushTimer !== null) {
            clearTimeout(sshInputFlushTimer);
            sshInputFlushTimer = null;
        }
        pendingSshInputBuffer.length = 0;
        pendingSshInputSessionId = '';
        pendingSshInputCharCount = 0;
    };

    const schedulePendingSshInputFlush = (delay = SSH_INPUT_FLUSH_DELAY) => {
        if (sshInputFlushTimer !== null) return;
        sshInputFlushTimer = setTimeout(() => {
            sshInputFlushTimer = null;
            flushPendingSshInput();
        }, delay);
    };

    function flushPendingSshInput() {
        const targetSessionId = pendingSshInputSessionId;
        const currentWs = ws.value;
        if (!currentWs || currentWs.readyState !== WebSocket.OPEN) {
            clearPendingSshInput();
            return;
        }

        // Share the event loop with rendering and other terminal sessions during large pastes.
        const deadline = performance.now() + SSH_INPUT_FLUSH_DELAY;
        let frames = 0;
        while (pendingSshInputBuffer.length) {
            if (currentWs.bufferedAmount >= SSH_INPUT_BUFFERED_AMOUNT_LIMIT) {
                schedulePendingSshInputFlush(SSH_INPUT_BACKPRESSURE_FLUSH_DELAY);
                return;
            }
            const data = takePendingSshInputFrame();
            try {
                sendSshInputFrame(currentWs, targetSessionId, data);
                connectionDiagnostics.value.sentSshInputFrames += 1;
            } catch (error) {
                connectionDiagnostics.value.sendFailureCount += 1;
                if (!pendingSshInputCharCount) notifyInputRejected();
                clearPendingSshInput();
                console.error(`[WebSocket ${instanceSessionId}] 刷新 SSH 输入队列失败:`, error, { sessionId: targetSessionId, length: data.length });
                return;
            }
            if (++frames >= 8 || performance.now() >= deadline) break;
        }
        if (pendingSshInputCharCount) schedulePendingSshInputFlush();
        else pendingSshInputSessionId = '';
    }

    function takePendingSshInputFrame(): string {
        let data = '';
        let consumed = 0;
        while (consumed < pendingSshInputBuffer.length && data.length < SSH_INPUT_FRAME_CHARS) {
            const next = pendingSshInputBuffer[consumed];
            let take = Math.min(next.length, SSH_INPUT_FRAME_CHARS - data.length);
            // Each frame is encoded independently, so keep surrogate pairs together.
            if (take < next.length && /[\uD800-\uDBFF]/.test(next.charAt(take - 1))) take--;
            if (!take) break;
            data += next.slice(0, take);
            if (take === next.length) consumed++;
            else {
                pendingSshInputBuffer[consumed] = next.slice(take);
                break;
            }
        }
        pendingSshInputBuffer.splice(0, consumed);
        pendingSshInputCharCount -= data.length;

        return data;
    }

    const enqueuePendingSshInput = (targetSessionId: string, data: string) => {
        if (pendingSshInputSessionId && pendingSshInputSessionId !== targetSessionId) {
            flushPendingSshInput();
            // Retire the old session’s timer even when its queue drained synchronously.
            clearPendingSshInput();
        }

        if (pendingSshInputCharCount + data.length > SSH_INPUT_PENDING_CHAR_LIMIT) {
            notifyInputRejected();
            return;
        }
        pendingSshInputSessionId = targetSessionId;
        pendingSshInputBuffer.push(data);
        connectionDiagnostics.value.queuedSshInputFrames += 1;
        pendingSshInputCharCount += data.length;
        schedulePendingSshInputFlush();
    };

    const serializeMessage = (message: WebSocketMessage) => {
        const payload = message.payload;
        if (
            message.type === 'ssh:input' &&
            typeof message.sessionId === 'string' &&
            payload !== null &&
            typeof payload === 'object' &&
            !Array.isArray(payload) &&
            typeof payload.data === 'string' &&
            hasOnlyFields(message, sshInputMessageFieldSet) &&
            hasOnlyFields(payload as Record<string, unknown>, sshInputPayloadFieldSet)
        ) {
            return serializeSshInputMessage(message.sessionId, payload.data);
        }

        return JSON.stringify(message);
    };

    const sendSerializedMessage = (messageString: string, errorContext: unknown) => {
        if (ws.value && ws.value.readyState === WebSocket.OPEN) {
            try {
                connectionDiagnostics.value.sentSshInputFrames += 1;
                ws.value.send(messageString);
            } catch (e) {
                connectionDiagnostics.value.sendFailureCount += 1;
                console.error(`[WebSocket ${instanceSessionId}] 发送消息失败:`, e, errorContext);
            }
        } else {
            console.warn(`[WebSocket ${instanceSessionId}] 无法发送消息，连接未打开。状态: ${connectionStatus.value}, ReadyState: ${ws.value?.readyState}`);
        }
    };

    /**
     * 发送 WebSocket 消息
     * @param {WebSocketMessage} message - 要发送的消息对象
     */
    const sendMessage = (message: WebSocketMessage) => {
        try {
            sendSerializedMessage(serializeMessage(message), message);
        } catch (e) {
            console.error(`[WebSocket ${instanceSessionId}] 序列化消息失败:`, e, message);
        }
    };

    const getBufferedAmount = () => {
        const bufferedAmount = ws.value?.bufferedAmount ?? 0;
        connectionDiagnostics.value.lastBufferedAmount = bufferedAmount;
        return bufferedAmount;
    };

    const sendSshInput = (targetSessionId: string, data: string) => {
        if (!data.length) return;
        const currentWs = ws.value;
        if (!currentWs || currentWs.readyState !== WebSocket.OPEN) {
            console.warn(`[WebSocket ${instanceSessionId}] 无法发送 SSH 输入，连接未打开。状态: ${connectionStatus.value}, ReadyState: ${currentWs?.readyState}`);
            return;
        }

        if (data.length > SSH_INPUT_FRAME_CHARS || pendingSshInputBuffer.length > 0 || currentWs.bufferedAmount > SSH_INPUT_BUFFERED_AMOUNT_LIMIT) {
            enqueuePendingSshInput(targetSessionId, data);
            return;
        }

        try {
            connectionDiagnostics.value.sentSshInputFrames += 1;
            sendSshInputFrame(currentWs, targetSessionId, data);
        } catch (binaryError) {
            try {
                connectionDiagnostics.value.sentSshInputFrames += 1;
                currentWs.send(serializeSshInputMessage(targetSessionId, data));
            } catch (jsonError) {
                connectionDiagnostics.value.sendFailureCount += 1;
                notifyInputRejected();
                console.error(`[WebSocket ${instanceSessionId}] 发送 SSH 输入失败:`, jsonError, { binaryError, sessionId: targetSessionId, length: data.length });
            }
        }
    };

    const encodeBase64Utf8 = (data: string) => {
        const bytes = textEncoder.encode(data);
        let binary = '';
        const chunkSize = 0x8000;
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
        }
        return btoa(binary);
    };

    const sendTelnetInput = (targetSessionId: string, data: string) => {
        sendMessage({
            type: 'telnet:input',
            payload: {
                sessionId: targetSessionId,
                data: encodeBase64Utf8(data),
            },
        });
    };

    /**
     * 注册一个消息处理器
     * @param {string} type - 要监听的消息类型
     * @param {MessageHandler} handler - 处理函数
     * @returns {Function} 一个用于注销此处理器的函数
     */
    const onMessage = (type: string, handler: MessageHandler): (() => void) => {
        if (!messageHandlers.has(type)) {
            messageHandlers.set(type, new Set());
        }
        const handlersSet = messageHandlers.get(type);
        if (handlersSet) {
             handlersSet.add(handler);
             // console.debug(`[WebSocket ${instanceSessionId}] 已注册处理器: ${type}`);
        }

        // 返回注销函数
        return () => {
            const currentSet = messageHandlers.get(type);
            if (currentSet) {
                currentSet.delete(handler);
                // console.debug(`[WebSocket ${instanceSessionId}] 已注销处理器: ${type}`);
                if (currentSet.size === 0) {
                    messageHandlers.delete(type);
                }
            }
        };
    };

    const onSshOutput = (handler: SshOutputHandler): (() => void) => {
        sshOutputHandlers.add(handler);
        return () => {
            sshOutputHandlers.delete(handler);
        };
    };

    // 注意：没有在此处使用 onUnmounted。
    // disconnect 方法需要由外部调用者 (例如 WorkspaceView) 在会话关闭时显式调用。

    const respondToAuth = (requestId: string, answers: string[] | null): void => {
        if (authChallenge.value?.requestId !== requestId) return;
        if (answers === null) { disconnect(); return; }
        if (!ws.value || ws.value.readyState !== WebSocket.OPEN) { disconnect(); return; }
        try {
            // Authentication answers must never enter the generic sender's error logging.
            ws.value.send(JSON.stringify({ type: 'ssh:auth-response', payload: { requestId, answers } }));
            authChallenge.value = null;
            nativeTerminalReady.value = false;
        } catch { disconnect(); }
    };

    // 返回此实例的状态和方法
    return {
        authChallenge: shallowReadonly(authChallenge),
        respondToAuth,
        // 状态 (只读引用)
        isNativeSsh: options?.engine === 'openssh',
        isTerminalReady: computed(() => nativeTerminalReady.value || connectionStatus.value === 'connected'),
        isConnected: computed(() => connectionStatus.value === 'connected'),
        isSftpReady: readonly(isSftpReady),
        connectionStatus: readonly(connectionStatus),
        statusMessage: readonly(statusMessage),
        connectionDiagnostics: readonly(connectionDiagnostics),

        // 方法
        connect,
        disconnect,
        sendMessage,
        getBufferedAmount,
        sendSshInput,
        sendTelnetInput,
        onSshOutput,
        onMessage,
    };
}
