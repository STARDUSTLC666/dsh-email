import Pop3Command from 'node-pop3';
import { isIP } from 'node:net';
import { mailCaCertificates } from './mail-tls.js';
import { openMailSocket } from './network.js';
export class Pop3WireError extends Error {
}
export class Pop3CommandError extends Pop3WireError {
    command;
    constructor(command) {
        super('POP3 服务器不支持或拒绝了 ' + command);
        this.command = command;
    }
}
/** Pin node-pop3 0.15.3: retain its connection/command API, bound binary framing here. */
class BoundedPop3 extends Pop3Command {
    responseLimit = 8 * 1024 * 1024;
    parts = [];
    received = 0;
    totalReceived = 0;
    lineBytes = 0;
    _updateStream() {
        this.parts = [];
        this.received = 0;
        this.lineBytes = 0;
        const stream = super._updateStream();
        stream.on('error', () => { });
        return stream;
    }
    _pushStream(buffer) {
        this.received += buffer.length;
        this.totalReceived += buffer.length;
        if (this.received > this.responseLimit || this.totalReceived > 64 * 1024 * 1024) {
            this.emit('error', new Pop3WireError('POP3 响应超过大小上限'));
            this._socket?.destroy();
            return;
        }
        let start = 0;
        while (start < buffer.length) {
            const lf = buffer.indexOf(10, start);
            const piece = buffer.subarray(start, lf < 0 ? undefined : lf + 1);
            this.parts.push(piece);
            this.lineBytes += piece.length;
            if (this.lineBytes > 1024 * 1024 || this.parts.length > 8192) {
                this.emit('error', new Pop3WireError('POP3 单行过长或分片过多'));
                this._socket?.destroy();
                return;
            }
            if (lf < 0)
                return;
            const line = this.parts.length === 1 ? piece : Buffer.concat(this.parts);
            this.parts = [];
            this.lineBytes = 0;
            if (line.length < 2 || line.at(-2) !== 13) {
                this.emit('error', new Pop3WireError('POP3 响应格式无效'));
                this._socket?.destroy();
                return;
            }
            if (line.length === 3 && line[0] === 46) {
                this._endStream();
                return;
            }
            this._stream?.push(line[0] === 46 && line[1] === 46 ? line.subarray(1) : line);
            start = lf + 1;
        }
    }
    endConnection;
    terminate(error) { this.endConnection?.(error); }
    attachSocket(socket) {
        this._socket = socket;
        socket.setKeepAlive(true);
        return new Promise((resolve, reject) => {
            let settled = false, terminated = false;
            const clear = () => { this.removeListener('error', onGreetingError); };
            const onGreetingError = (error) => { if (settled)
                return; settled = true; clear(); reject(error); };
            const terminate = (error) => {
                if (terminated)
                    return;
                terminated = true;
                // Commands wait for client error/response after the greeting has settled;
                // stream consumers need the same error, never a successful partial body.
                this.emit('error', error);
                this._stream?.destroy(error);
                this._stream = null;
                this._socket = null;
                this._pendingResponseBuffer = Buffer.alloc(0);
                this.parts = [];
                this.received = 0;
                this.lineBytes = 0;
                clear();
                socket.removeListener('data', onData);
                socket.removeListener('end', onEnd);
                socket.removeListener('timeout', onTimeout);
                socket.setTimeout(0);
                socket.pause();
                socket.destroy();
            };
            this.endConnection = terminate;
            const onSocketError = (error) => { terminate(Object.assign(error, { eventName: 'error' })); };
            const onClose = () => {
                terminate(Object.assign(new Error('close'), { eventName: 'close' }));
                // Keep error handling until actual close: destroy/error/abort can race.
                socket.removeListener('error', onSocketError);
                socket.removeListener('close', onClose);
                this.endConnection = undefined;
            };
            const onEnd = () => { terminate(Object.assign(new Error('end'), { eventName: 'end' })); };
            const onTimeout = () => { terminate(Object.assign(new Error('timeout'), { eventName: 'timeout' })); };
            this.once('error', onGreetingError);
            const onData = (incoming) => {
                if (this._stream) {
                    this._pushStream(incoming);
                    return;
                }
                let buffer = incoming;
                if (this._pendingResponseBuffer.length) {
                    buffer = Buffer.concat([this._pendingResponseBuffer, incoming]);
                    this._pendingResponseBuffer = Buffer.alloc(0);
                }
                const end = buffer.indexOf('\r\n');
                if (end < 0) {
                    if (buffer.length > 16384) {
                        this.emit('error', new Pop3WireError('POP3 状态行过长'));
                        socket.destroy();
                        return;
                    }
                    if (buffer[0] === 43 || buffer[0] === 45)
                        this._pendingResponseBuffer = Buffer.from(buffer);
                    return;
                }
                if (end > 16384) {
                    this.emit('error', new Pop3WireError('POP3 状态行过长'));
                    socket.destroy();
                    return;
                }
                if (buffer[0] === 45) {
                    const error = Object.assign(new Error(buffer.subarray(5, end).toString()), {
                        eventName: 'error', command: this._command.startsWith('PASS ') ? 'PASS ***' : this._command,
                    });
                    this.emit('error', error);
                    return;
                }
                if (buffer[0] !== 43) {
                    onGreetingError(new Error('Unexpected response'));
                    return;
                }
                const info = buffer.subarray(4, end).toString();
                const [commandName, msgNumber] = (this._command || '').split(' ', 2);
                let stream = null;
                if (['RETR', 'TOP', 'CAPA'].includes(commandName) || (!msgNumber && ['LIST', 'UIDL'].includes(commandName))) {
                    stream = this._updateStream();
                    const body = buffer.subarray(end + 2);
                    if (body.length)
                        this._pushStream(body);
                }
                this.emit('response', info, stream);
                if (!settled) {
                    settled = true;
                    clear();
                    resolve();
                }
            };
            socket.on('data', onData);
            socket.on('error', onSocketError);
            socket.once('close', onClose);
            socket.once('end', onEnd);
            if (this.timeout !== undefined)
                socket.setTimeout(this.timeout, onTimeout);
            socket.resume();
        });
    }
}
/** One exclusive, bounded session. No model-generated command or server error is returned. */
export async function withPop3(cfg, task, signal, options = {}, context = { accountId: cfg.user, input: cfg.network }) {
    const endpoint = cfg.pop3;
    if (!endpoint || cfg.transport !== 'pop3')
        throw new Error('POP3 账号配置无效');
    if (/[\r\n\0]/.test(cfg.authUser + cfg.authPassword))
        throw new Error('POP3 登录凭据不能包含换行');
    const cancel = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(options.timeoutMs ?? 120000)]);
    cancel.throwIfAborted();
    // Trust the OS store as well as Node's bundled roots (see mail-tls.ts); an
    // explicit caller-supplied CA still wins.
    const ca = options.tlsOptions?.ca ?? mailCaCertificates();
    const tlsOptions = { ...options.tlsOptions, ...(ca !== undefined ? { ca } : {}), servername: isIP(endpoint.host) ? undefined : endpoint.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' };
    const client = new BoundedPop3({ host: endpoint.host, port: endpoint.port, tls: false,
        timeout: Math.min(60000, Math.max(1000, endpoint.socketTimeoutMs ?? 15000)),
        user: cfg.authUser, password: cfg.authPassword, parseStreamToString: false,
        tlsOptions });
    const ownedSocket = { current: null };
    const errors = (error) => { client._stream?.destroy(error); };
    client.on('error', errors);
    let rejectAbort = () => { };
    const aborted = new Promise((_, reject) => { rejectAbort = reject; });
    const stop = () => {
        const reason = cancel.reason instanceof Error ? cancel.reason : new Error('POP3 操作已取消');
        rejectAbort(reason);
        client.terminate(reason);
    };
    cancel.addEventListener('abort', stop, { once: true });
    const wire = { signal: cancel, async command(name, args = [], limit = 8 * 1024 * 1024) {
            cancel.throwIfAborted();
            if (!['USER', 'PASS', 'STAT', 'UIDL', 'LIST', 'TOP', 'RETR', 'QUIT'].includes(name)
                || args.some(v => /[\r\n\0]/.test(String(v))))
                throw new Error('无效 POP3 命令');
            client.responseLimit = limit;
            let result;
            try {
                result = await client.command(name, ...args);
            }
            catch (error) {
                if (error instanceof Pop3WireError)
                    throw error;
                if (error !== null && typeof error === 'object' && 'command' in error && String(error.command).split(' ')[0] === name)
                    throw new Pop3CommandError(name);
                throw error;
            }
            const [info, stream] = result;
            if (!stream)
                return { info };
            const chunks = [];
            let size = 0;
            for await (const chunk of stream) {
                cancel.throwIfAborted();
                const data = Buffer.from(chunk);
                size += data.length;
                if (size > limit)
                    throw new Pop3WireError('POP3 响应超过大小上限');
                chunks.push(data);
            }
            cancel.throwIfAborted();
            return { info, bytes: Buffer.concat(chunks, size) };
        } };
    try {
        return await Promise.race([(async () => {
                const connectTimeout = Math.min(60000, Math.max(1000, endpoint.connectionTimeoutMs ?? 10000));
                const connectSignal = AbortSignal.any([cancel, AbortSignal.timeout(connectTimeout)]);
                const socket = await openMailSocket(context, { protocol: 'pop3', host: endpoint.host, port: endpoint.port, secure: endpoint.secure }, connectSignal, tlsOptions);
                ownedSocket.current = socket;
                await client.attachSocket(socket);
                await wire.command('USER', [cfg.authUser]);
                await wire.command('PASS', [cfg.authPassword]);
                const value = await task(wire);
                cancel.throwIfAborted();
                let timer;
                try {
                    await Promise.race([wire.command('QUIT').catch(() => { }), new Promise(resolve => { timer = setTimeout(resolve, 500); })]);
                }
                finally {
                    clearTimeout(timer);
                }
                return value;
            })(), aborted]);
    }
    catch (error) {
        if (cancel.aborted)
            throw cancel.reason;
        // Authentication responses can quote passwords; only our actionable generic error leaves here.
        if (error instanceof Pop3WireError)
            throw error;
        throw new Error('POP3 连接或读取失败：请检查主机、TLS、授权码、服务是否开启，或稍后重试');
    }
    finally {
        cancel.removeEventListener('abort', stop);
        client.terminate(new Error('POP3 会话已结束'));
        client.removeListener('error', errors);
        ownedSocket.current?.destroy();
        ownedSocket.current = null;
    }
}
