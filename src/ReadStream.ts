// Import using the core specifier `stream` so Node/host built-ins take precedence
// and React Native resolves `"stream": "npm:readable-stream@^4.7.0"` consistently.
// Keep this as `stream` rather than raw `readable-stream` so `instanceof` checks
// across packages share the same Readable prototype.
import { Readable, ReadableOptions } from 'stream';
import { NitroFileSystem, nodeFsError } from './native';
import { Buffer } from 'react-native-nitro-buffer';
import { getFlags, PathLike, normalizePath } from './index';


export interface ReadStreamOptions extends ReadableOptions {
    flags?: string;
    encoding?: BufferEncoding;
    fd?: number | null;
    mode?: number;
    autoClose?: boolean;
    emitClose?: boolean;
    start?: number;
    end?: number;
    highWaterMark?: number;
}

export class ReadStream extends Readable {
    path: PathLike | Buffer;

    fd: number | null;
    flags: string = 'r';
    mode: number = 0o666;
    start: number | undefined;
    end: number | undefined;
    pos: number;
    bytesRead: number = 0;
    autoClose: boolean;
    _fileClosed: boolean = false;
    pending: boolean = false;
    private _waitingReady: boolean = false;

    constructor(path: PathLike | Buffer, options?: ReadStreamOptions | BufferEncoding) {
        if (typeof options === 'string') {
            options = { encoding: options };
        }
        if (options && typeof options === 'object' && options.encoding !== undefined && options.encoding !== null) {
            if (typeof options.encoding !== 'string' || !Buffer.isEncoding(options.encoding)) {
                const err = new TypeError(`The argument '${options.encoding}' is invalid encoding. Received 'encoding'`) as NodeJS.ErrnoException;
                err.code = 'ERR_INVALID_ARG_VALUE';
                throw err;
            }
        }
        if (options && typeof options === 'object' && options.start !== undefined && options.end !== undefined && options.start > options.end) {
            const err = new RangeError(`The value of "start" is out of range. It must be <= "end" (here: ${options.end}). Received ${options.start}`) as NodeJS.ErrnoException;
            err.code = 'ERR_OUT_OF_RANGE';
            throw err;
        }

        // @ts-ignore
        super(options);

        this.path = path;
        this.fd = options?.fd === undefined ? null : options.fd;
        this.flags = options?.flags === undefined ? 'r' : options.flags;
        this.mode = options?.mode === undefined ? 0o666 : options.mode;
        this.start = options?.start;
        this.end = options?.end ?? Infinity;
        this.pos = this.start ?? 0;
        this.autoClose = options?.autoClose === undefined ? true : options.autoClose;

        if (this.fd === null) {
            this.pending = true;
            this._open();
        } else {
            this.pending = false;
        }

        // Handle closing cleanly
        this.on('end', () => {
            if (this.autoClose) {
                this.close();
            }
        });
    }

    _open() {
        const flagNum = getFlags(this.flags);

        try {
            // To be safe and async-like, we use immediate
            setImmediate(() => {
                try {
                    const normalizedPath = (this.path instanceof Buffer) ? this.path.toString() : normalizePath(this.path);
                    const fd = NitroFileSystem.open(normalizedPath, flagNum, this.mode);
                    if (fd < 0) {
                        this.emit('error', nodeFsError('open', normalizedPath));
                        this._fileClosed = true;
                        return;
                    }
                    this.fd = fd;
                    this.pending = false;
                    this.emit('open', fd);
                    this.emit('ready');
                } catch (e) {
                    this.emit('error', e);
                    this._fileClosed = true;
                }
            });
        } catch (e) {
            this.emit('error', e);
            this._fileClosed = true;
        }
    }

    _read(n: number) {
        if (this.pending) {
            if (!this._waitingReady) {
                this._waitingReady = true;
                this.once('ready', () => {
                    this._waitingReady = false;
                    this._read(n);
                });
            }
            return;
        }

        if (this._fileClosed || this.fd === null) {
            this.push(null);
            return;
        }

        const toRead = Math.min(n, (this.end !== undefined && this.end !== Infinity) ? (this.end - this.pos + 1) : n);
        if (toRead <= 0) {
            this.push(null);
            return;
        }

        // Allocate buffer
        const buffer = Buffer.allocUnsafe(toRead);

        try {
            // We use the sync read from native for now, wrapped in simple async structure of Readable
            // Ideally we'd have an async read API in Rust/C++.
            // Since JS thread shouldn't block, we assume for now small reads are fast or FS is fast.
            // CAUTION: This blocks JS thread!
            // But we don't have async read in Nitro yet (except implementing it via Thread).

            const bytesRead = NitroFileSystem.read(this.fd, buffer.buffer, buffer.byteOffset, toRead, this.pos);

            if (bytesRead > 0) {
                this.bytesRead += bytesRead;
                this.pos += bytesRead;
                this.push(buffer.slice(0, bytesRead));
            } else if (bytesRead < 0) {
                const p = (this.path instanceof Buffer) ? this.path.toString() : normalizePath(this.path);
                this.emit('error', nodeFsError('read', p));
            } else {
                this.push(null);
            }
        } catch (e) {
            this.emit('error', e);
        }
    }

    close(cb?: (err?: NodeJS.ErrnoException | null) => void) {
        if (this._fileClosed) {
            if (cb) cb();
            return;
        }

        if (this.fd !== null) {
            try {
                NitroFileSystem.close(this.fd);
                this.fd = null;
            } catch (e: any) {
                if (cb) cb(e);
                else this.emit('error', e);
                return;
            }
        }

        this._fileClosed = true;
        this.emit('close');
        if (cb) cb();
    }
}
