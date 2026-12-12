import { EventEmitter } from 'events';
import { Buffer } from 'react-native-nitro-buffer';

function makeClosedError(): Error {
    const err = new Error('file closed') as Error & { code: string };
    err.code = 'EBADF';
    return err;
}

export interface FileHandleOps {
    closeSync(fd: number): void;
    readSync(fd: number, buffer: any, offset: number, length: number, position: number | null): number;
    readvSync(fd: number, buffers: any[], position?: number | null): number;
    writeSync(fd: number, bufferOrString: any, offsetOrPos?: any, lengthOrEnc?: any, position?: any): number;
    writevSync(fd: number, buffers: any[], position?: number | null): number;
    fstatSync(fd: number, options?: any): any;
    fchmodSync(fd: number, mode: number): void;
    fchownSync(fd: number, uid: number, gid: number): void;
    fdatasyncSync(fd: number): void;
    fsyncSync(fd: number): void;
    ftruncateSync(fd: number, len?: number): void;
    futimesSync(fd: number, atime: any, mtime: any): void;
    appendFileSync(fd: number, data: any, options?: any): void;
    createReadStream(path: any, options?: any): any;
    createWriteStream(path: any, options?: any): any;
}

let opsRef: FileHandleOps | null = null;

export function bindFileHandleOps(ops: FileHandleOps): void {
    opsRef = ops;
}

function getOps(): FileHandleOps {
    if (!opsRef) throw new Error('FileHandle operations not bound');
    return opsRef;
}

export class FileHandle extends EventEmitter {
    private _fd: number;
    private _closed = false;

    constructor(fd: number) {
        super();
        if (typeof fd !== 'number') {
            throw new TypeError('FileHandle requires a numeric file descriptor');
        }
        this._fd = fd;
    }

    get fd(): number {
        return this._closed ? -1 : this._fd;
    }

    private _ensureOpen(): number {
        if (this._closed) throw makeClosedError();
        return this._fd;
    }

    async appendFile(data: string | Uint8Array, options?: any): Promise<void> {
        const fd = this._ensureOpen();
        getOps().appendFileSync(fd, data, options);
    }

    async chmod(mode: number): Promise<void> {
        const fd = this._ensureOpen();
        getOps().fchmodSync(fd, mode);
    }

    async chown(uid: number, gid: number): Promise<void> {
        if (typeof uid !== 'number' || !Number.isInteger(uid)) {
            const err = new TypeError(`The "uid" argument must be of type number. Received ${typeof uid === 'string' ? `type string ('${uid}')` : typeof uid}`) as TypeError & { code: string };
            err.code = 'ERR_INVALID_ARG_TYPE';
            throw err;
        }
        if (typeof gid !== 'number' || !Number.isInteger(gid)) {
            const err = new TypeError(`The "gid" argument must be of type number. Received ${typeof gid === 'string' ? `type string ('${gid}')` : typeof gid}`) as TypeError & { code: string };
            err.code = 'ERR_INVALID_ARG_TYPE';
            throw err;
        }
        const fd = this._ensureOpen();
        getOps().fchownSync(fd, uid, gid);
    }

    async close(): Promise<void> {
        if (this._closed) return;
        this._closed = true;
        try {
            getOps().closeSync(this._fd);
        } finally {
            this.emit('close');
        }
    }

    createReadStream(options?: any): any {
        const fd = this._ensureOpen();
        return getOps().createReadStream(null, { ...options, fd, autoClose: options?.autoClose ?? false });
    }

    createWriteStream(options?: any): any {
        const fd = this._ensureOpen();
        return getOps().createWriteStream(null, { ...options, fd, autoClose: options?.autoClose ?? false });
    }

    async datasync(): Promise<void> {
        const fd = this._ensureOpen();
        getOps().fdatasyncSync(fd);
    }

    async read(buffer?: any, offset?: any, length?: any, position?: any): Promise<{ bytesRead: number; buffer: any }> {
        const fd = this._ensureOpen();
        let buf = buffer;
        let off = offset;
        let len = length;
        let pos = position;
        if (typeof buf === 'string') {
            const err = new TypeError(`The "options" argument must be of type object. Received type string ('${buf}')`) as TypeError & { code: string };
            err.code = 'ERR_INVALID_ARG_TYPE';
            throw err;
        }
        if (buf && typeof buf === 'object' && !ArrayBuffer.isView(buf) && !(buf instanceof ArrayBuffer)) {
            const opts = buf;
            buf = opts.buffer ?? Buffer.alloc(16384);
            off = opts.offset ?? 0;
            len = opts.length ?? (buf.byteLength - off);
            pos = opts.position ?? null;
        } else {
            if (!buf) buf = Buffer.alloc(16384);
            if (off === undefined) off = 0;
            if (len === undefined) len = buf.byteLength - off;
            if (pos === undefined) pos = null;
        }
        const bytesRead = getOps().readSync(fd, buf, off, len, pos);
        return { bytesRead, buffer: buf };
    }

    async readFile(options?: any): Promise<any> {
        const fd = this._ensureOpen();
        const encoding = typeof options === 'string' ? options : options?.encoding;
        if (encoding !== undefined && encoding !== null && (typeof encoding !== 'string' || !Buffer.isEncoding(encoding))) {
            const err = new TypeError(`The argument '${String(encoding)}' is invalid encoding. Received 'encoding'`) as TypeError & { code: string };
            err.code = 'ERR_INVALID_ARG_VALUE';
            throw err;
        }
        const st = getOps().fstatSync(fd);
        const size = typeof st?.size === 'number' && st.size > 0 ? st.size : 0;
        let result: Buffer;
        if (size > 0) {
            const buf = Buffer.alloc(size);
            let total = 0;
            while (total < size) {
                const n = getOps().readSync(fd, buf, total, size - total, total);
                if (n <= 0) break;
                total += n;
            }
            result = total === size ? buf : buf.subarray(0, total);
        } else {
            const chunks: Buffer[] = [];
            let pos = 0;
            while (true) {
                const buf = Buffer.alloc(16384);
                const n = getOps().readSync(fd, buf, 0, buf.length, pos);
                if (n <= 0) break;
                chunks.push(buf.subarray(0, n));
                pos += n;
            }
            result = Buffer.concat(chunks);
        }
        return encoding ? result.toString(encoding) : result;
    }

    readLines(options?: any): AsyncIterableIterator<string> {
        const encoding = typeof options === 'string' ? options : options?.encoding;
        if (encoding !== undefined && encoding !== null && (typeof encoding !== 'string' || !Buffer.isEncoding(encoding))) {
            const err = new TypeError(`The argument '${String(encoding)}' is invalid encoding. Received 'encoding'`) as TypeError & { code: string };
            err.code = 'ERR_INVALID_ARG_VALUE';
            throw err;
        }
        const self = this;
        return (async function* () {
            const content = await self.readFile({ ...(typeof options === 'string' ? { encoding: options } : options), encoding: encoding ?? 'utf8' });
            const text = typeof content === 'string' ? content : Buffer.from(content).toString('utf8');
            if (text.length === 0) return;
            const lines = text.split(/\r?\n/);
            if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
            for (const line of lines) {
                yield line;
            }
        })();
    }

    readableWebStream(_options?: any): any {
        const fd = this._ensureOpen();
        const RS = (globalThis as any).ReadableStream;
        if (typeof RS !== 'function') {
            throw new Error('ReadableStream is not available');
        }
        const handle = this;
        return new RS({
            async pull(controller: any) {
                try {
                    const buf = Buffer.alloc(16384);
                    const { bytesRead } = await handle.read(buf, 0, buf.length, null);
                    if (bytesRead === 0) {
                        controller.close();
                    } else {
                        controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, bytesRead));
                    }
                } catch (e) {
                    controller.error(e);
                }
            },
            cancel() {
                return handle.close();
            },
        });
    }

    async readv(buffers: ArrayBufferView[], position: number | null = null): Promise<{ bytesRead: number; buffers: ArrayBufferView[] }> {
        const fd = this._ensureOpen();
        const bytesRead = getOps().readvSync(fd, buffers, position);
        return { bytesRead, buffers };
    }

    async stat(options?: any): Promise<any> {
        const fd = this._ensureOpen();
        return getOps().fstatSync(fd, options);
    }

    async sync(): Promise<void> {
        const fd = this._ensureOpen();
        getOps().fsyncSync(fd);
    }

    async truncate(len = 0): Promise<void> {
        const fd = this._ensureOpen();
        getOps().ftruncateSync(fd, len);
    }

    async utimes(atime: any, mtime: any): Promise<void> {
        const fd = this._ensureOpen();
        getOps().futimesSync(fd, atime, mtime);
    }

    async write(bufferOrString: any, offsetOrPos?: any, lengthOrEnc?: any, position?: any): Promise<{ bytesWritten: number; buffer: any }> {
        const fd = this._ensureOpen();
        if (typeof bufferOrString === 'string') {
            const bytesWritten = getOps().writeSync(fd, bufferOrString, offsetOrPos, lengthOrEnc);
            return { bytesWritten, buffer: bufferOrString };
        }
        const off = offsetOrPos ?? 0;
        const len = lengthOrEnc ?? (bufferOrString.byteLength - off);
        const pos = position ?? null;
        const bytesWritten = getOps().writeSync(fd, bufferOrString, off, len, pos);
        return { bytesWritten, buffer: bufferOrString };
    }

    async writeFile(data: string | Uint8Array, options?: any): Promise<void> {
        const fd = this._ensureOpen();
        const encoding = typeof options === 'string' ? options : options?.encoding;
        const buf = typeof data === 'string' ? Buffer.from(data, encoding) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        getOps().ftruncateSync(fd, 0);
        let written = 0;
        while (written < buf.length) {
            const n = getOps().writeSync(fd, buf, written, buf.length - written, written);
            if (n <= 0) break;
            written += n;
        }
    }

    async writev(buffers: ArrayBufferView[], position: number | null = null): Promise<{ bytesWritten: number; buffers: ArrayBufferView[] }> {
        const fd = this._ensureOpen();
        const bytesWritten = getOps().writevSync(fd, buffers, position);
        return { bytesWritten, buffers };
    }

    async [Symbol.asyncDispose](): Promise<void> {
        await this.close();
    }
}
