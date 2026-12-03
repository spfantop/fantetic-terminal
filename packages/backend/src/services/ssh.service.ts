import { createLogger } from '../logging/logger';
import { Client, ClientChannel, ConnectConfig } from 'ssh2';
import { enableKeyboardPasswordAuth } from './ssh-keyboard-auth';
import type { SshAuthInteraction } from './ssh-interactive-auth';
import { SocksClient, SocksClientOptions } from 'socks';
import http from 'http';
import net from 'net';
import * as ConnectionRepository from '../connections/connection.repository';
import *   as ProxyRepository from '../proxies/proxy.repository';
import { decrypt } from '../utils/crypto';
import * as SshKeyService from '../ssh_keys/ssh_key.service';
import {
    mergeSshTestConnectionDetails,
    type SshTestConnectionOverrides,
} from './connection-test-overrides';

const logger = createLogger('SshService');
const CONNECT_TIMEOUT = 20000; // 连接超时时间 (毫秒)
const TEST_TIMEOUT = 15000; // 测试连接超时时间 (毫秒)
// 挂起会话可能经历浏览器休眠、VPN 重连等短暂网络抖动；ssh2 会在超过次数后主动销毁 socket。
// 10 秒 × (30 + 1) 次约为 5 分钟，既避免短暂抖动导致掉线，也保留真实失联后的资源回收。
const DEFAULT_SSH_KEEPALIVE_INTERVAL_MS = 10000;
const DEFAULT_SSH_KEEPALIVE_COUNT_MAX = 30;

const readClampedIntegerEnv = (name: string, fallback: number, min: number, max: number): number => {
    const rawValue = process.env[name];
    if (!rawValue) return fallback;

    const parsedValue = Number.parseInt(rawValue, 10);
    if (!Number.isFinite(parsedValue)) return fallback;

    return Math.min(max, Math.max(min, parsedValue));
};

const resolveSshKeepaliveConfig = (): Pick<ConnectConfig, 'keepaliveInterval' | 'keepaliveCountMax'> => ({
    keepaliveInterval: readClampedIntegerEnv('SSH_KEEPALIVE_INTERVAL_MS', DEFAULT_SSH_KEEPALIVE_INTERVAL_MS, 1000, 60000),
    keepaliveCountMax: readClampedIntegerEnv('SSH_KEEPALIVE_COUNT_MAX', DEFAULT_SSH_KEEPALIVE_COUNT_MAX, 2, 30),
});


interface JumpHostRawConfig {
  id?: string | number; // Optional: an identifier for the hop from config
  name?: string;        // Optional: a name for the hop from config
  host: string;
  port: number;
  username: string;
  auth_method: 'password' | 'key';
  encrypted_password?: string | null;
  ssh_key_id?: number | null;
  encrypted_private_key?: string | null;
  encrypted_passphrase?: string | null;
}

export interface JumpHostDetail {
  id: string; // Unique ID for this hop instance (e.g., generated or from config)
  name?: string; // Optional name for logging
  host: string;
  port: number;
  username: string;
  auth_method: 'password' | 'key';
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

export interface DecryptedConnectionDetails {
    authentication?: SshAuthInteraction;
    id: number;
    name: string;
    host: string;
    port: number;
    username: string;
    auth_method: 'password' | 'key';
    password?: string; // Decrypted
    privateKey?: string; // Decrypted
    passphrase?: string; // Decrypted
    proxy?: {
        id: number;
        name: string;
        type: 'SOCKS5' | 'HTTP';
        host: string;
        port: number;
        username?: string;
        password?: string; // Decrypted
    } | null;
    jump_chain?: JumpHostDetail[]; 
    connection_proxy_setting?: 'proxy' | 'jump' | null; 
}

/**
 * 获取并解密指定 ID 的完整连接信息（包括代理）
 * @param connectionId 连接 ID
 * @returns Promise<DecryptedConnectionDetails> 解密后的连接详情
 * @throws Error 如果连接配置未找到或解密失败
 */
export const getConnectionDetails = async (connectionId: number): Promise<DecryptedConnectionDetails> => {
    const rawConnInfo = await ConnectionRepository.findFullConnectionById(connectionId);

    if (!rawConnInfo) {
        throw new Error(`连接配置 ID ${connectionId} 未找到。`);
    }

    const typedRawConnInfo = rawConnInfo as typeof rawConnInfo & { jump_chain?: string | null; proxy_type?: 'proxy' | 'jump' | null };

    try {
        const fullConnInfo: DecryptedConnectionDetails = {
            id: typedRawConnInfo.id,
            name: typedRawConnInfo.name ?? (() => { throw new Error(`Connection ID ${connectionId} has null name.`); })(),
            host: typedRawConnInfo.host ?? (() => { throw new Error(`Connection ID ${connectionId} has null host.`); })(),
            port: typedRawConnInfo.port ?? (() => { throw new Error(`Connection ID ${connectionId} has null port.`); })(),
            username: typedRawConnInfo.username ?? (() => { throw new Error(`Connection ID ${connectionId} has null username.`); })(),
            auth_method: typedRawConnInfo.auth_method ?? (() => { throw new Error(`Connection ID ${connectionId} has null auth_method.`); })(),
            password: undefined,
            privateKey: undefined,
            passphrase: undefined,
            proxy: null,
            jump_chain: undefined,
            connection_proxy_setting: typedRawConnInfo.proxy_type ?? null,
        };

        if (fullConnInfo.auth_method === 'password' && rawConnInfo.encrypted_password) {
            fullConnInfo.password = decrypt(rawConnInfo.encrypted_password);
        }
        else if (fullConnInfo.auth_method === 'key') {
            if (typedRawConnInfo.ssh_key_id) {
                const storedKeyDetails = await SshKeyService.getDecryptedSshKeyById(typedRawConnInfo.ssh_key_id);
                if (!storedKeyDetails) {
                    throw new Error(`关联的 SSH 密钥 (ID: ${typedRawConnInfo.ssh_key_id}) 未找到。`);
                }
                fullConnInfo.privateKey = storedKeyDetails.privateKey;
                fullConnInfo.passphrase = storedKeyDetails.passphrase;
            } else if (typedRawConnInfo.encrypted_private_key) {
                fullConnInfo.privateKey = decrypt(typedRawConnInfo.encrypted_private_key);
                if (typedRawConnInfo.encrypted_passphrase) {
                    fullConnInfo.passphrase = decrypt(typedRawConnInfo.encrypted_passphrase);
                }
            } else {
                 logger.warn('私钥认证缺少密钥配置', { connectionId });
            }
        }

        if (typedRawConnInfo.proxy_db_id) {
             const proxyName = typedRawConnInfo.proxy_name ?? (() => { throw new Error(`Proxy for Connection ID ${connectionId} has null name.`); })();
             const proxyType = typedRawConnInfo.actual_proxy_server_type ?? (() => { throw new Error(`Proxy for Connection ID ${connectionId} (actual_proxy_server_type) has null type.`); })();
             const proxyHost = typedRawConnInfo.proxy_host ?? (() => { throw new Error(`Proxy for Connection ID ${connectionId} has null host.`); })();
             const proxyPort = typedRawConnInfo.proxy_port ?? (() => { throw new Error(`Proxy for Connection ID ${connectionId} has null port.`); })();
             if (proxyType !== 'SOCKS5' && proxyType !== 'HTTP') {
                throw new Error(`Proxy for Connection ID ${connectionId} has invalid actual_proxy_server_type: ${proxyType}`);
             }
            fullConnInfo.proxy = {
                id: typedRawConnInfo.proxy_db_id,
                name: proxyName,
                type: proxyType,
                host: proxyHost,
                port: proxyPort,
                username: typedRawConnInfo.proxy_username || undefined,
                password: typedRawConnInfo.proxy_encrypted_password ? decrypt(typedRawConnInfo.proxy_encrypted_password) : undefined,
            };
        }

        // 修改条件判断和 JSON.parse 以使用正确的字段名 jump_chain
        if (typedRawConnInfo.jump_chain) {
            try {
                const jumpHostConnectionIds: number[] = JSON.parse(typedRawConnInfo.jump_chain);

                if (Array.isArray(jumpHostConnectionIds) && jumpHostConnectionIds.length > 0) {
                    fullConnInfo.jump_chain = []; // Initialize for JumpHostDetail objects

                    for (let i = 0; i < jumpHostConnectionIds.length; i++) {
                        const hopConnectionId = jumpHostConnectionIds[i];
                        if (typeof hopConnectionId !== 'number') {
                            throw new Error(`Jump host ID at index ${i} in jump_chain for connection ${connectionId} is not a number. Found: ${hopConnectionId}`);
                        }
                        if (hopConnectionId === connectionId) {
                            throw new Error(`Connection ${connectionId} cannot have itself (ID: ${hopConnectionId}) in its own jump_chain. This would cause a loop.`);
                        }


                        const hopTargetDetails: DecryptedConnectionDetails = await getConnectionDetails(hopConnectionId);

                        const decryptedHop: JumpHostDetail = {
                            id: `hop-${connectionId}-via-${hopConnectionId}-idx-${i}`, // A unique ID for this specific hop in this chain
                            name: hopTargetDetails.name || `Jump Host ${i + 1} (Conn ID ${hopConnectionId})`,
                            host: hopTargetDetails.host,
                            port: hopTargetDetails.port,
                            username: hopTargetDetails.username,
                            auth_method: hopTargetDetails.auth_method,
                            // Credentials should already be decrypted by the recursive call
                            password: hopTargetDetails.password,
                            privateKey: hopTargetDetails.privateKey,
                            passphrase: hopTargetDetails.passphrase,
                        };
                        
                        fullConnInfo.jump_chain.push(decryptedHop);
                    }
                }
            } catch (parseOrProcessError: any) {
                throw new Error(`解析或处理跳板机配置失败 (连接ID ${connectionId}): ${parseOrProcessError.message}`);
            }
        }

        return fullConnInfo;
    } catch (decryptError: any) {
        throw new Error(`处理凭证或配置失败: ${decryptError.message}`);
    }
};

function connectionError(message: string, cause: Error): Error {
    const error = new Error(message);
    if ('code' in cause) Object.assign(error, { code: cause.code });
    if ('level' in cause) Object.assign(error, { level: cause.level });
    return error;
}

// --- Helper function to set up SSH client listeners and initiate connection ---
const _setupSshClientListenersAndConnect = (
    client: Client,
    config: ConnectConfig,
    isFinalClient: boolean,
    connectionIdForUpdate: number | null,
    authentication?: SshAuthInteraction,
): Promise<Client> => {
    return new Promise((resolve, reject) => {

        let handshakeFailed = false;
        const eventHandlers = {
            ready: async () => {
                if (isFinalClient && connectionIdForUpdate !== null && connectionIdForUpdate !== -1) { // -1 for unsaved tests
                    try {
                        const currentTimeSeconds = Math.floor(Date.now() / 1000);
                        await ConnectionRepository.updateLastConnected(connectionIdForUpdate, currentTimeSeconds);
                    } catch (updateError) {
                        logger.warn('更新最近连接时间失败', { connectionId: connectionIdForUpdate, error: updateError });
                    }
                }
                if (!handshakeFailed) resolve(client);
            },
            error: (err: Error) => {
                // ssh2 may emit a protocol error after a socket error and before close.
                // The first failure settles this attempt; keep listening until close.
                if (handshakeFailed) return;
                handshakeFailed = true;
                client.removeListener('ready', eventHandlers.ready);
                try {
                    client.end();
                } catch (error) {
                    logger.warn('关闭 SSH 客户端失败', { connectionId: connectionIdForUpdate, error });
                }
                reject(err);
            },
            close: () => {
                client.removeListener('ready', eventHandlers.ready);
                client.removeListener('error', eventHandlers.error);
                client.removeListener('close', eventHandlers.close);
                if (handshakeFailed) return;
                handshakeFailed = true;
                reject(new Error('SSH connection closed before authentication completed'));
            }
        };

        client.once('ready', eventHandlers.ready);
        client.on('error', eventHandlers.error);
        client.on('close', eventHandlers.close);

        enableKeyboardPasswordAuth(client, config, authentication);
        client.connect(config);
    });
};

// --- Helper function for direct SSH connection ---
const _establishDirectSshConnection = (
    connDetails: DecryptedConnectionDetails,
    timeout: number
): Promise<Client> => {
    const sshClient = new Client();
    const connectConfig: ConnectConfig = {
        host: connDetails.host,
        port: connDetails.port,
        username: connDetails.username,
        password: connDetails.password,
        privateKey: connDetails.privateKey,
        passphrase: connDetails.passphrase,
        readyTimeout: timeout,
        ...resolveSshKeepaliveConfig(),
    };

    return _setupSshClientListenersAndConnect(
        sshClient,
        connectConfig,
        true, // isFinalClient
        connDetails.id,
        connDetails.authentication,
    );
};

// --- Helper functions for proxy connections ---
const _connectViaSocksProxy = (
    destinationHost: string,
    destinationPort: number,
    proxyDetails: NonNullable<DecryptedConnectionDetails['proxy']>,
    timeout: number
): Promise<net.Socket> => {
    return new Promise((resolve, reject) => {
        const socksOptions: SocksClientOptions = {
            proxy: {
                host: proxyDetails.host,
                port: proxyDetails.port,
                type: 5,
                userId: proxyDetails.username,
                password: proxyDetails.password
            },
            command: 'connect',
            destination: { host: destinationHost, port: destinationPort },
            timeout: timeout,
        };

        SocksClient.createConnection(socksOptions)
            .then(({ socket }) => {
                resolve(socket);
            })
            .catch(socksError => {
                const errMsg = `SOCKS5 proxy ${proxyDetails.host}:${proxyDetails.port} connection failed: ${socksError.message}`;
                reject(connectionError(errMsg, socksError));
            });
    });
};

const _connectViaHttpProxy = (
    destinationHost: string,
    destinationPort: number,
    proxyDetails: NonNullable<DecryptedConnectionDetails['proxy']>,
    timeout: number
): Promise<net.Socket> => {
    return new Promise((resolve, reject) => {
        const reqOptions: http.RequestOptions = {
            method: 'CONNECT',
            host: proxyDetails.host,
            port: proxyDetails.port,
            path: `${destinationHost}:${destinationPort}`,
            timeout: timeout,
            agent: false
        };
        if (proxyDetails.username) {
            const auth = 'Basic ' + Buffer.from(proxyDetails.username + ':' + (proxyDetails.password || '')).toString('base64');
            reqOptions.headers = {
                ...reqOptions.headers,
                'Proxy-Authorization': auth,
                'Proxy-Connection': 'Keep-Alive',
                'Host': `${destinationHost}:${destinationPort}`
            };
        }

        const req = http.request(reqOptions);

        req.on('connect', (res, socket, head) => {
            if (res.statusCode === 200) {
                resolve(socket);
            } else {
                socket.destroy();
                const errMsg = `HTTP proxy ${proxyDetails.host}:${proxyDetails.port} connection failed (status: ${res.statusCode})`;
                reject(new Error(errMsg));
            }
        });
        req.on('error', (err) => {
            const errMsg = `HTTP proxy ${proxyDetails.host}:${proxyDetails.port} request error: ${err.message}`;
            reject(connectionError(errMsg, err));
        });
        req.on('timeout', () => {
            req.destroy();
            const errMsg = `HTTP proxy ${proxyDetails.host}:${proxyDetails.port} connection timed out`;
            reject(new Error(errMsg));
        });
        req.end();
    });
};

const _getDecryptedProxyDetails = async (
    proxyId: number,
): Promise<NonNullable<DecryptedConnectionDetails['proxy']>> => {
    const rawProxyInfo = await ProxyRepository.findProxyById(proxyId);
    if (!rawProxyInfo) {
        throw new Error(`代理 ID ${proxyId} 未找到。`);
    }

    try {
        const proxyName = rawProxyInfo.name ?? (() => { throw new Error(`Proxy ID ${proxyId} has null name.`); })();
        const proxyType = rawProxyInfo.type ?? (() => { throw new Error(`Proxy ID ${proxyId} has null type.`); })();
        const proxyHost = rawProxyInfo.host ?? (() => { throw new Error(`Proxy ID ${proxyId} has null host.`); })();
        const proxyPort = rawProxyInfo.port ?? (() => { throw new Error(`Proxy ID ${proxyId} has null port.`); })();

        if (proxyType !== 'SOCKS5' && proxyType !== 'HTTP') {
            throw new Error(`Proxy ID ${proxyId} has invalid type: ${proxyType}`);
        }

        return {
            id: rawProxyInfo.id,
            name: proxyName,
            type: proxyType,
            host: proxyHost,
            port: proxyPort,
            username: rawProxyInfo.username || undefined,
            password: rawProxyInfo.encrypted_password ? decrypt(rawProxyInfo.encrypted_password) : undefined,
        };
    } catch (decryptError: any) {
        throw new Error(`处理代理凭证失败: ${decryptError.message}`);
    }
};

const _establishProxyConnection = async (
    connDetails: DecryptedConnectionDetails,
    timeout: number
): Promise<Client> => {
    const proxy = connDetails.proxy!;

    const sshClient = new Client();
    const baseConnectConfig: ConnectConfig = {
        username: connDetails.username,
        password: connDetails.password,
        privateKey: connDetails.privateKey,
        passphrase: connDetails.passphrase,
        readyTimeout: timeout,
        ...resolveSshKeepaliveConfig(),
    };

    let proxySocket: net.Socket;
    if (proxy.type === 'SOCKS5') {
        proxySocket = await _connectViaSocksProxy(connDetails.host, connDetails.port, proxy, timeout);
    } else if (proxy.type === 'HTTP') {
        proxySocket = await _connectViaHttpProxy(connDetails.host, connDetails.port, proxy, timeout);
    } else {
        throw new Error(`Unsupported proxy type: ${proxy.type}`);
    }

    const connectConfigWithSocket: ConnectConfig = {
        ...baseConnectConfig,
        sock: proxySocket,
        // host and port are for the final destination; ssh2 uses sock if provided
        host: connDetails.host, // Kept for clarity/logging, not strictly needed by ssh2 with sock
        port: connDetails.port, // Kept for clarity/logging
    };

    return _setupSshClientListenersAndConnect(
        sshClient,
        connectConfigWithSocket,
        true, // isFinalClient
        connDetails.id,
        connDetails.authentication,
    );

};

// --- Helper function for preparing ConnectConfig for each jump hop ---
function _prepareConnectConfigForHop(
    hopDetail: JumpHostDetail,
    previousStream: ClientChannel | null,
    timeout: number
): ConnectConfig {
    const config: ConnectConfig = {
        username: hopDetail.username,
        readyTimeout: timeout,
        ...resolveSshKeepaliveConfig(),
    };
    if (hopDetail.auth_method === 'password') {
        config.password = hopDetail.password;
    } else {
        config.privateKey = hopDetail.privateKey;
        config.passphrase = hopDetail.passphrase;
    }

    if (previousStream) {
        config.sock = previousStream as any; // ssh2 types ClientChannel, but it's a Duplex stream
    } else {
        config.host = hopDetail.host;
        config.port = hopDetail.port;
    }
    return config;
}

// --- Core recursive logic for multi-hop SSH connection ---
async function _establishConnectionViaJumpChainRecursive(
    hopIndex: number,
    previousStream: ClientChannel | null,
    jumpChainDetails: JumpHostDetail[],
    finalTargetDetails: DecryptedConnectionDetails,
    activeClients: Client[], // Stores successfully connected intermediate clients for cleanup
    timeoutPerHop: number
): Promise<Client> {
    return new Promise<Client>((resolveOuter, rejectOuter) => {
        let failed = false;
        const cleanupAndReject = (error: Error, clientOnError?: Client) => {
            if (failed) return;
            failed = true;
            const clients = activeClients.splice(0).reverse();
            if (clientOnError && !clients.includes(clientOnError)) clients.unshift(clientOnError);
            for (const client of clients) {
                try {
                    client.end();
                } catch (closeError) {
                    logger.warn('关闭 SSH 跳板连接失败', { connectionId: finalTargetDetails.id, error: closeError });
                }
            }
            rejectOuter(error);
        };

        // Base case: All jump hosts are connected. Now connect to the final target.
        if (hopIndex === jumpChainDetails.length) {
            if (!previousStream) {
                return cleanupAndReject(new Error("SshService: Jump chain exhausted but no stream to final target. This indicates an internal logic error."));
            }

            const finalClient = new Client();

            const finalConnectConfig: ConnectConfig = {
                sock: previousStream as any,
                username: finalTargetDetails.username,
                password: finalTargetDetails.password,
                privateKey: finalTargetDetails.privateKey,
                passphrase: finalTargetDetails.passphrase,
                readyTimeout: timeoutPerHop,
                ...resolveSshKeepaliveConfig(),
            };
            
            _setupSshClientListenersAndConnect(
                finalClient,
                finalConnectConfig,
                true, // isFinalClient
                finalTargetDetails.id,
                finalTargetDetails.authentication,
            )
            .then(client => {
                client.once('close', () => { for (const hop of activeClients.splice(0).reverse()) hop.end(); });
                resolveOuter(client); // Successfully connected to final target
            })
            .catch(err => {
                cleanupAndReject(connectionError(`Final target connection error for ${finalTargetDetails.name} (via jump chain): ${err.message}`, err), finalClient);
            });
            return; // Exit promise executor
        }

        // Recursive step: Connect to the current jump host
        const currentJumpHostDetails = jumpChainDetails[hopIndex];
        const currentHopLogPrefix = `SshService: JumpHop[${hopIndex + 1}/${jumpChainDetails.length}] (${currentJumpHostDetails.name || currentJumpHostDetails.host}:${currentJumpHostDetails.port}) -> `;

        const currentHopClient = new Client();
        const connectConfigForThisHop = _prepareConnectConfigForHop(currentJumpHostDetails, previousStream, timeoutPerHop);
        
        // Define specific handlers for this intermediate hop
        const currentHopHandlers = {
            ready: () => {
                activeClients.push(currentHopClient); // Add to activeClients only AFTER successful connection

                const isLastJumpHost = hopIndex === jumpChainDetails.length - 1;
                const nextTargetHost = isLastJumpHost ? finalTargetDetails.host : jumpChainDetails[hopIndex + 1].host;
                const nextTargetPort = isLastJumpHost ? finalTargetDetails.port : jumpChainDetails[hopIndex + 1].port;

                currentHopClient.forwardOut(
                    '127.0.0.1', 0, nextTargetHost, nextTargetPort, // Listen on any local port on the jump host
                    (err, nextStream) => {
                        if (failed) { nextStream?.destroy(); return; }
                        if (err) {
                            // currentHopClient is in activeClients, cleanupAndReject will handle it.
                            return cleanupAndReject(connectionError(`${currentHopLogPrefix}forwardOut to ${nextTargetHost}:${nextTargetPort} failed: ${err.message}`, err), currentHopClient);
                        }
                        _establishConnectionViaJumpChainRecursive(
                            hopIndex + 1, nextStream, jumpChainDetails, finalTargetDetails, activeClients, timeoutPerHop
                        )
                        .then(resolveOuter) // Propagate success
                        .catch(rejectOuter); // Propagate failure (cleanup handled by deeper calls or cleanupAndReject)
                    }
                );
            },
            error: (err: Error) => {
                currentHopClient.removeListener('ready', currentHopHandlers.ready); // 'ready' is once
                cleanupAndReject(connectionError(`${currentHopLogPrefix}connection error: ${err.message}`, err), currentHopClient);
            },
            close: () => {
                currentHopClient.removeListener('ready', currentHopHandlers.ready); // 'ready' is once
                currentHopClient.removeListener('error', currentHopHandlers.error);
                cleanupAndReject(new Error('SSH jump connection closed before authentication completed'), currentHopClient);
            }
        };
        
        currentHopClient.once('ready', currentHopHandlers.ready);
        currentHopClient.on('error', currentHopHandlers.error);
        currentHopClient.once('close', currentHopHandlers.close);

        enableKeyboardPasswordAuth(currentHopClient, connectConfigForThisHop, finalTargetDetails.authentication);
        try {
            currentHopClient.connect(connectConfigForThisHop);
        } catch (error) {
            cleanupAndReject(error instanceof Error ? error : new Error(String(error)), currentHopClient);
        }
    });
}


/**
 * 根据解密后的连接详情建立 SSH 连接（处理代理和跳板机）
 * @param connDetails - 解密后的连接详情
 * @param timeout - 连接超时时间 (毫秒)，可选
 * @returns Promise<Client> 连接成功的 SSH Client 实例
 * @throws Error 如果连接失败
 */
export const establishSshConnection = (
    connDetails: DecryptedConnectionDetails,
    timeout: number = CONNECT_TIMEOUT
): Promise<Client> => {

    if (connDetails.connection_proxy_setting === 'jump') {
        if (connDetails.jump_chain && connDetails.jump_chain.length > 0) {
            return _establishConnectionViaJumpChainRecursive(
                0, // hopIndex
                null, // previousStream
                connDetails.jump_chain,
                connDetails, // finalTargetDetails
                [], // activeClients (for cleanup of intermediate hops)
                timeout // timeoutPerHop (can be refined if needed per hop)
            );
        } else {
            logger.warn('跳板链配置为空，尝试直连', { connectionId: connDetails.id });
            return _establishDirectSshConnection(connDetails, timeout);
        }
    } else if (connDetails.connection_proxy_setting === 'proxy') {
        if (connDetails.proxy) {
            return _establishProxyConnection(connDetails, timeout);
        } else {
            logger.warn('代理配置为空，尝试直连', { connectionId: connDetails.id });
            return _establishDirectSshConnection(connDetails, timeout);
        }
    } else {
        return _establishDirectSshConnection(connDetails, timeout);
    }
};


/**
 * 在已连接的 SSH Client 上打开 Shell 通道
 * @param sshClient - 已连接的 SSH Client 实例
 * @returns Promise<ClientChannel> Shell 通道实例
 * @throws Error 如果打开 Shell 失败
 */
export const openShell = (sshClient: Client): Promise<ClientChannel> => {
    return new Promise((resolve, reject) => {
        sshClient.shell((err, stream) => {
            if (err) {
                return reject(new Error(`打开 Shell 失败: ${err.message}`));
            }
            resolve(stream);
        });
    });
};

/**
 * 测试给定 ID 的 SSH 连接（包括代理）
 * @param connectionId 连接 ID
 * @param overrides 编辑态表单的覆盖字段；未提供的凭证字段沿用已保存凭证
 * @returns Promise<{ latency: number }> - 如果连接成功则 resolve 包含延迟的对象，否则 reject
 * @throws Error 如果连接失败或配置错误
 */
export const testConnection = async (
    connectionId: number,
    overrides?: SshTestConnectionOverrides,
): Promise<{ latency: number }> => {
    let sshClient: Client | null = null;
    const startTime = Date.now();
    try {
        const savedConnDetails = await getConnectionDetails(connectionId);
        const connDetails: DecryptedConnectionDetails = {
            ...savedConnDetails,
            ...mergeSshTestConnectionDetails(savedConnDetails, overrides),
        };

        if (overrides && Object.prototype.hasOwnProperty.call(overrides, 'ssh_key_id') && overrides.ssh_key_id) {
            const storedKeyDetails = await SshKeyService.getDecryptedSshKeyById(overrides.ssh_key_id);
            if (!storedKeyDetails) {
                throw new Error(`选择的 SSH 密钥 (ID: ${overrides.ssh_key_id}) 未找到。`);
            }
            connDetails.privateKey = storedKeyDetails.privateKey;
            connDetails.passphrase = storedKeyDetails.passphrase;
            connDetails.password = undefined;
        }

        if (overrides && Object.prototype.hasOwnProperty.call(overrides, 'proxy_id')) {
            if (overrides.proxy_id) {
                connDetails.proxy = await _getDecryptedProxyDetails(overrides.proxy_id);
                connDetails.connection_proxy_setting = 'proxy';
            } else if (connDetails.connection_proxy_setting === 'proxy') {
                connDetails.proxy = null;
                connDetails.connection_proxy_setting = null;
            }
        }

        sshClient = await establishSshConnection(connDetails, TEST_TIMEOUT);
        const endTime = Date.now();
        const latency = endTime - startTime;
        return { latency };
    } finally {
        if (sshClient) {
            sshClient.end();
        }
    }
};


/**
 * 测试未保存的 SSH 连接信息（包括代理）
 * @param connectionConfig - 包含连接参数的对象
 * @returns Promise<{ latency: number }> - 如果连接成功则 resolve 包含延迟的对象，否则 reject
 * @throws Error 如果连接失败或配置错误
 */
export const testUnsavedConnection = async (connectionConfig: {
    host: string;
    port: number;
    username: string;
    auth_method: 'password' | 'key';
    password?: string;
    private_key?: string;
    passphrase?: string;
    ssh_key_id?: number | null;
    proxy_id?: number | null;
}): Promise<{ latency: number }> => {
    let sshClient: Client | null = null;
    const startTime = Date.now();
    try {
        const tempConnDetails: DecryptedConnectionDetails = {
            id: -1, // Temporary ID for non-persistent connection
            name: `Test-${connectionConfig.host}`,
            host: connectionConfig.host,
            port: connectionConfig.port,
            username: connectionConfig.username,
            auth_method: connectionConfig.auth_method,
            password: undefined,
            privateKey: undefined,
            passphrase: undefined,
            proxy: null,
            connection_proxy_setting: connectionConfig.proxy_id ? 'proxy' : null,
        };

        if (tempConnDetails.auth_method === 'password') {
            tempConnDetails.password = connectionConfig.password;
        } else {
            if (connectionConfig.ssh_key_id) {
                const storedKeyDetails = await SshKeyService.getDecryptedSshKeyById(connectionConfig.ssh_key_id);
                if (!storedKeyDetails) {
                    throw new Error(`选择的 SSH 密钥 (ID: ${connectionConfig.ssh_key_id}) 未找到。`);
                }
                tempConnDetails.privateKey = storedKeyDetails.privateKey;
                tempConnDetails.passphrase = storedKeyDetails.passphrase;
            } else {
                tempConnDetails.privateKey = connectionConfig.private_key;
                tempConnDetails.passphrase = connectionConfig.passphrase;
            }
        }

        if (connectionConfig.proxy_id) {
            tempConnDetails.proxy = await _getDecryptedProxyDetails(connectionConfig.proxy_id);
            tempConnDetails.connection_proxy_setting = 'proxy'; // Ensure this is set
        } else {
            tempConnDetails.connection_proxy_setting = null; // Explicitly no proxy
        }

        sshClient = await establishSshConnection(tempConnDetails, TEST_TIMEOUT);

        const endTime = Date.now();
        const latency = endTime - startTime;
        return { latency };
    } finally {
        if (sshClient) {
            sshClient.end();
        }
    }
};
