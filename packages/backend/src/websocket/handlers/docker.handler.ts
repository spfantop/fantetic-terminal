import { isDockerContainerTarget } from '../../docker/container-target';
import { AuthenticatedWebSocket, ClientState, DockerContainer, DockerStats } from '../types';
import { parsePortsString } from '../utils';
import { clientStates, settingsService } from '../state';
import WebSocket from 'ws';
import { createLogger } from '../../logging/logger';

const logger = createLogger('DockerWebSocketHandler');

const DEFAULT_DOCKER_STATUS_INTERVAL_SECONDS = 2;
const DOCKER_MANAGER_ENABLED_KEY = 'dockerManagerEnabled';

async function isDockerManagerEnabled(): Promise<boolean> {
    try {
        const enabled = await settingsService.getSetting(DOCKER_MANAGER_ENABLED_KEY);
        return enabled !== 'false';
    } catch (error) {
        logger.error('读取 Docker 管理开关失败，保留默认启用状态', { error });
        return true;
    }
}

type DockerStatus = { available: boolean; containers: DockerContainer[] };
const pendingStatus = new WeakMap<ClientState, Promise<DockerStatus>>();
const lastPollStage = new WeakMap<ClientState, string>();
const DOCKER_COMMAND_TIMEOUT_MS = 10_000;

const subscriptions = new WeakMap<ClientState, AbortController>();

function runStatusCommand(state: ClientState, command: string, signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted || !state.sshClient || state.ws.readyState !== WebSocket.OPEN) {
            reject(new Error('SSH session closed'));
            return;
        }
        let channel: import('ssh2').ClientChannel | undefined;
        let settled = false;
        let stdout = '';
        let stderr = '';
        const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            state.ws.off('close', onDisconnect);
            signal?.removeEventListener('abort', onDisconnect);
            if (error) {
                channel?.destroy();
                reject(error);
            } else {
                resolve({ stdout, stderr });
            }
        };
        const onDisconnect = () => finish(new Error('SSH session closed'));
        const timer = setTimeout(() => finish(Object.assign(new Error('Docker status command timed out'), { code: 'ETIMEDOUT' })), DOCKER_COMMAND_TIMEOUT_MS);
        state.ws.once('close', onDisconnect);
        signal?.addEventListener('abort', onDisconnect, { once: true });
        try {
            state.sshClient.exec(command, { pty: false }, (error, stream) => {
                if (error) return finish(error);
                stream.on('error', finish);
                if (settled) {
                    stream.destroy();
                    return;
                }
                channel = stream;
                stream.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
                stream.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
                stream.once('close', (code: number | undefined) => {
                    finish(code ? Object.assign(new Error('Docker status command failed'), { code }) : undefined);
                });
            });
        } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
        }
    });
}

export function fetchRemoteDockerStatus(state: ClientState): Promise<DockerStatus> {
    const active = pendingStatus.get(state);
    if (active) return active;
    let stage = 'ready';
    let code: unknown;
    const signal = subscriptions.get(state)?.signal;
    const result = collectDockerStatus(state, (failedStage, error) => {
        if (stage !== 'ready') return;
        stage = failedStage;
        if (error instanceof Error && 'code' in error) code = error.code;
    }, signal).then(status => {
        if (signal?.aborted) return status;
        if (!status.available && stage === 'ready') stage = 'version';
        if (state.ws.readyState === WebSocket.OPEN && lastPollStage.get(state) !== stage) {
            if (stage !== 'ready') {
                logger.warn(status.available ? '远端 Docker 状态采集不完整' : '远端 Docker 不可用',
                    { connectionId: state.dbConnectionId, stage, code });
            } else if (lastPollStage.has(state)) {
                logger.info('远端 Docker 状态采集已恢复', { connectionId: state.dbConnectionId });
            }
            lastPollStage.set(state, stage);
        }
        return status;
    }).finally(() => { if (pendingStatus.get(state) === result) pendingStatus.delete(state); });
    pendingStatus.set(state, result);
    return result;
}

async function collectDockerStatus(state: ClientState, recordFailure: (stage: string, error: unknown) => void, signal?: AbortSignal): Promise<DockerStatus> {
    if (!state || !state.sshClient) {
        return { available: false, containers: [] };
    }

    let allContainers: DockerContainer[] = [];
    const statsMap = new Map<string, DockerStats>();

    try {
        const versionCommand = "docker version --format '{{.Server.Version}}'";
        const { stdout: versionStdout, stderr: versionStderr } = await runStatusCommand(state, versionCommand, signal);

        if (versionStderr.includes('command not found') ||
            versionStderr.includes('permission denied') ||
            versionStderr.includes('Cannot connect to the Docker daemon')) {
            return { available: false, containers: [] };
        }

        if (!versionStdout.trim()) {
            return { available: false, containers: [] };
        }
    } catch (error) {
        recordFailure('version', error);
        return { available: false, containers: [] };
    }

    try {
        const psCommand = "docker ps -a --no-trunc --format '{{json .}}'";
        const { stdout: psStdout, stderr: psStderr } = await runStatusCommand(state, psCommand, signal);

        if (psStderr.includes('command not found') ||
            psStderr.includes('permission denied') ||
            psStderr.includes('Cannot connect to the Docker daemon')) {
            recordFailure('list', undefined);
            return { available: false, containers: [] };
        }

        const lines = psStdout.trim() ? psStdout.trim().split('\n') : [];
        allContainers = lines
            .map(line => {
                try {
                    const data = JSON.parse(line);
                    if (typeof data.ID !== 'string' || !data.ID) throw new Error('Missing Docker container ID');
                    const container: DockerContainer = {
                        id: data.ID,
                        Names: typeof data.Names === 'string' ? data.Names.split(',') : (data.Names || []),
                        Image: data.Image || '',
                        ImageID: data.ImageID || '',
                        Command: data.Command || '',
                        Created: data.CreatedAt || 0,
                        State: data.State || 'unknown',
                        Status: data.Status || '',
                        Ports: parsePortsString(data.Ports),
                        Labels: data.Labels || {},
                        stats: null
                    };
                    return container;
                } catch (parseError) {
                    recordFailure('list-parse', parseError);
                    return null;
                }
            })
            .filter((container): container is DockerContainer => container !== null);
    } catch (error) {
        recordFailure('list', error);
        return { available: false, containers: [] };
    }

    const hasRunningContainers = allContainers.some(c => c.State === 'running');

    if (hasRunningContainers) {
        try {
            const statsCommand = `docker stats --no-stream --format '{{json .}}'`;
            const { stdout: statsStdout, stderr: statsStderr } = await runStatusCommand(state, statsCommand, signal);

            if (statsStderr) {
                recordFailure('stats', undefined);
            }

            const statsLines = statsStdout.trim() ? statsStdout.trim().split('\n') : [];
            statsLines.forEach(line => {
                try {
                    const statsData = JSON.parse(line) as DockerStats;
                    if (statsData.ID) {
                        statsMap.set(statsData.ID, statsData);
                    }
                } catch (parseError) {
                    recordFailure('stats-parse', parseError);
                }
            });
        } catch (error: any) {
            recordFailure('stats', error);
        }
    }

    allContainers.forEach(container => {
        const shortId = container.id.substring(0, 12);
        const stats = statsMap.get(container.id) || statsMap.get(shortId);
        if (stats) {
            container.stats = stats;
        }
    });

    return { available: true, containers: allContainers };
}

export async function handleDockerGetStatus(ws: AuthenticatedWebSocket, sessionId: string | undefined): Promise<void> {
    if (!(await isDockerManagerEnabled())) {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'docker:status:update', payload: { available: false, containers: [] } }));
        return;
    }
    const state = sessionId ? clientStates.get(sessionId) : undefined;
    if (!state) {
        logger.warn('收到 Docker 状态请求但无活动会话', { userId: ws.userId, sessionId });
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'docker:status:error', payload: { message: 'Session state not found.' } }));
        return;
    }
    if (!state.sshClient) {
        logger.warn('收到 Docker 状态请求但无活动 SSH 连接', { userId: ws.userId, sessionId });
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'docker:status:error', payload: { message: 'SSH connection not active.' } }));
        return;
    }
    try {
        const subscription = subscriptions.get(state);
        const statusPayload = await fetchRemoteDockerStatus(state);
        if (subscription?.signal.aborted) return;
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'docker:status:update', payload: statusPayload }));
    } catch (error: any) {
        logger.error('手动获取 Docker 状态失败', { userId: ws.userId, sessionId, error });
        const errorMessage = error.message || 'Unknown error fetching status';
        const isUnavailable = errorMessage.includes('command not found') || errorMessage.includes('Cannot connect to the Docker daemon');
        if (ws.readyState === WebSocket.OPEN) {
            if (isUnavailable) {
                ws.send(JSON.stringify({ type: 'docker:status:update', payload: { available: false, containers: [] } }));
            } else {
                ws.send(JSON.stringify({ type: 'docker:status:error', payload: { message: `Failed to get remote Docker status: ${errorMessage}` } }));
            }
        }
    }
}

export async function handleDockerCommand(ws: AuthenticatedWebSocket, sessionId: string | undefined, payload: any): Promise<void> {
    if (!(await isDockerManagerEnabled())) {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'docker:command:error', payload: { command: payload?.command, message: 'Docker manager is disabled.' } }));
        return;
    }
    const state = sessionId ? clientStates.get(sessionId) : undefined;
    if (!state || !state.sshClient) {
        logger.warn('收到 Docker 命令请求但无活动 SSH 连接', { userId: ws.userId, sessionId });
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'docker:command:error', payload: { command: payload?.command, message: 'SSH connection not active.' } }));
        return;
    }
    const { containerId, command } = payload || {};
    if (!isDockerContainerTarget(containerId) || !command || !['start', 'stop', 'restart', 'remove'].includes(command)) {
        logger.warn('收到无效的 Docker 命令请求', { userId: ws.userId, sessionId });
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'docker:command:error', payload: { command: command, message: 'Invalid containerId or command.' } }));
        return;
    }

    let exitCode: number | null = null;
    try {
        let dockerCliCommand: string;
        switch (command) {
            case 'start': dockerCliCommand = `docker start ${containerId}`; break;
            case 'stop': dockerCliCommand = `docker stop ${containerId}`; break;
            case 'restart': dockerCliCommand = `docker restart ${containerId}`; break;
            case 'remove': dockerCliCommand = `docker rm -f ${containerId}`; break;
            default: throw new Error(`Unsupported command: ${command}`);
        }

        await new Promise<void>((resolve, reject) => {
            if (!state.sshClient) {
                return reject(new Error('SSH client disconnected before command execution.'));
            }
            state.sshClient.exec(dockerCliCommand, { pty: false }, (err, stream) => {
                if (err) return reject(err);
                stream.stderr.resume();
                stream.on('close', (code: number | null) => {
                    exitCode = code;
                    if (code === 0) resolve();
                    else reject(new Error(`Command failed with code ${code}.`));
                });
                stream.on('error', (execErr: Error) => reject(execErr));
            });
        });

        // Request a status update after a short delay
        setTimeout(() => {
            const currentState = clientStates.get(sessionId!); // Re-fetch state as it might have changed
            if (currentState && currentState.ws.readyState === WebSocket.OPEN) {
                currentState.ws.send(JSON.stringify({ type: 'request_docker_status_update' }));
            }
        }, 500);

    } catch (error: any) {
        logger.error('执行 Docker 命令失败', { connectionId: state.dbConnectionId, operation: command, exitCode, code: error?.code });
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'docker:command:error', payload: { command, containerId, message: `Failed to execute remote command: ${error.message}` } }));
    }
}

export async function handleDockerGetStats(ws: AuthenticatedWebSocket, sessionId: string | undefined, payload: any): Promise<void> {
    if (!(await isDockerManagerEnabled())) {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'docker:stats:error', payload: { containerId: payload?.containerId, message: 'Docker manager is disabled.' } }));
        return;
    }
    const state = sessionId ? clientStates.get(sessionId) : undefined;
    if (!state || !state.sshClient) {
        logger.warn('收到 Docker 指标请求但无活动 SSH 连接', { userId: ws.userId, sessionId });
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'docker:stats:error', payload: { containerId: payload?.containerId, message: 'SSH connection not active.' } }));
        return;
    }
    if (!isDockerContainerTarget(payload?.containerId)) {
        logger.warn('收到无效的 Docker 指标请求', { userId: ws.userId, sessionId });
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'docker:stats:error', payload: { containerId: payload?.containerId, message: 'Invalid containerId or command.' } }));
        return;
    }

    const containerId = payload.containerId;
    const command = `docker stats ${containerId} --no-stream --format '{{json .}}'`;

    try {
        const execResult = await runStatusCommand(state, command);

        if (execResult.stderr) {
            logger.error('Docker 指标查询产生标准错误输出', { sessionId, stderrByteLength: Buffer.byteLength(execResult.stderr) });
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'docker:stats:error', payload: { containerId, message: execResult.stderr.trim() || 'Error executing stats command.' } }));
            return;
        }

        if (!execResult.stdout) {
            logger.warn('Docker 指标查询没有输出', { sessionId });
            if (!execResult.stderr && ws.readyState === WebSocket.OPEN) {
                 ws.send(JSON.stringify({ type: 'docker:stats:error', payload: { containerId, message: 'No stats data received (container might be stopped).' } }));
            }
            return;
        }

        try {
            const statsData = JSON.parse(execResult.stdout.trim());
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'docker:stats:update', payload: { containerId, stats: statsData } }));
        } catch (parseError) {
            logger.error('解析 Docker 指标失败', { sessionId, error: parseError });
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'docker:stats:error', payload: { containerId, message: 'Failed to parse stats data.' } }));
        }

    } catch (error: any) {
        logger.error('执行 Docker 指标查询失败', { sessionId, error });
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'docker:stats:error', payload: { containerId, message: error.message || 'Failed to fetch Docker stats.' } }));
    }
}

export function stopDockerStatusPolling(sessionId: string): void {
    const state = clientStates.get(sessionId);
    if (!state) return;
    subscriptions.get(state)?.abort();
    subscriptions.delete(state);
    pendingStatus.delete(state);
    clearInterval(state.dockerStatusIntervalId);
    delete state.dockerStatusIntervalId;
}

export async function startDockerStatusPolling(sessionId: string): Promise<void> {
    const state = clientStates.get(sessionId);
    if (!state || subscriptions.has(state)) return;
    const subscription = new AbortController();
    subscriptions.set(state, subscription);
    if (!(await isDockerManagerEnabled()) || subscription.signal.aborted) return;
    let seconds = DEFAULT_DOCKER_STATUS_INTERVAL_SECONDS;
    try {
        const value = Number(await settingsService.getSetting('dockerStatusIntervalSeconds'));
        if (Number.isInteger(value) && value >= 1 && value <= 2_147_483) seconds = value;
    } catch (error) {
        logger.warn('读取 Docker 状态轮询间隔失败', { connectionId: state.dbConnectionId, error });
    }
    if (subscription.signal.aborted || clientStates.get(sessionId) !== state || state.ws.readyState !== WebSocket.OPEN || state.dockerStatusIntervalId) return;

    let collecting = false;
    const stop = () => {
        clearInterval(timer);
        if (state.dockerStatusIntervalId === timer) delete state.dockerStatusIntervalId;
    };
    const current = () => state.dockerStatusIntervalId === timer && clientStates.get(sessionId) === state
        && state.ws.readyState === WebSocket.OPEN && !!state.sshClient;
    const poll = async () => {
        if (!current()) return stop();
        if (collecting || state.ws.bufferedAmount > 512 * 1024) return;
        collecting = true;
        try {
            if (!(await isDockerManagerEnabled()) || !current()) return stop();
            const status = await fetchRemoteDockerStatus(state);
            if (!current()) return stop();
            state.ws.send(JSON.stringify({ type: 'docker:status:update', payload: status }));
            if (!status.available) stop();
        } catch (error) {
            logger.error('Docker 状态轮询失败', { connectionId: state.dbConnectionId, error });
        } finally {
            collecting = false;
        }
    };
    const timer = setInterval(poll, seconds * 1000);
    state.dockerStatusIntervalId = timer;
    await poll();
}
