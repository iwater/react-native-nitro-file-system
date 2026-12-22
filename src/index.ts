import { NitroFileSystem, nodeFsError } from './native'
import type { Stats as NitroStats, FilePickerOptions, DirectoryPickerOptions, PickedFile, PickedDirectory } from './specs/HybridFileSystem.nitro'
import { EventEmitter } from 'events'
import { Buffer } from 'react-native-nitro-buffer'
import { FileHandle, bindFileHandleOps } from './FileHandle'
import { compileGlobMatcher, globToRegex } from './glob'
import {
    StatFs,
    Stats,
    BigIntStats,
    Dirent,
    POSIX_MODE_AND_ACCESS_CONSTANTS,
    getFlagsFromConstants,
    normalizePath,
    toFileUri,
    toBigIntStatFs,
    createBundleAssetHelpers,
} from './shared'
import type {
    PathLike,
    HashAlgorithm,
    DiskSpaceInfo,
    BigIntStatFs,
    NitroPaths,
    FsConstants,
    ReadOptions,
    RmOptions,
    CpOptions,
    RmdirOptions,
    StatOptions,
    GlobOptions,
} from './shared'

export {
    FilePickerOptions,
    DirectoryPickerOptions,
    PickedFile,
    PickedDirectory,
    StatFs,
    Stats,
    BigIntStats,
    normalizePath,
    toFileUri,
}
export type {
    PathLike,
    HashAlgorithm,
    DiskSpaceInfo,
    BigIntStatFs,
    NitroPaths,
    FsConstants,
    ReadOptions,
    RmOptions,
    CpOptions,
    RmdirOptions,
    StatOptions,
    GlobOptions,
}

// --- Constants ---

// The `O_*` block is built from the platform's own values on purpose.
//
// It used to be a literal - and that literal was a **Linux** table compiled
// into every bundle. On macOS/iOS that is wrong, and it was wrong *silently*,
// because the native layer used a second hardcoded copy of the same Linux
// numbers. The two copies agreed with each other while both disagreed with
// Node, so `fs.openSync(p, 'w')` worked end-to-end while
// `fs.constants.O_CREAT` meant something else than it does in Node:
//
//   key       Linux   Darwin    so on Apple platforms the key actually meant
//   O_CREAT      64       512   O_TRUNC
//   O_TRUNC     512      1024   O_APPEND
//   O_APPEND   1024         8   O_ASYNC
//
// The values now come from the native layer, which reads them from the
// platform's <fcntl.h>. Two things fall out of that: `fs.constants` can never
// drift from the numbers `rn_fs_open()` interprets, and the *set* of exported
// keys matches Node's `fs.constants` on each platform (O_DIRECT / O_NOATIME do
// not exist on Darwin, O_SYMLINK does not exist on Linux).
//
// ⚠️ This order is the field order of the native `RNOpenFlags` struct and of
//    `openFlagValues` in specs/HybridFileSystem.nitro.ts. Changing one without
//    the others is caught by tests/parity/cases/os_constants.js.
const OPEN_FLAG_KEYS = [
    'O_RDONLY', 'O_WRONLY', 'O_RDWR', 'O_CREAT', 'O_EXCL', 'O_NOCTTY',
    'O_TRUNC', 'O_APPEND', 'O_DIRECTORY', 'O_NOATIME', 'O_NOFOLLOW',
    'O_SYNC', 'O_DSYNC', 'O_SYMLINK', 'O_DIRECT', 'O_NONBLOCK',
]

function buildOpenFlags(): Record<string, number> {
    const values = NitroFileSystem.openFlagValues
    const out: Record<string, number> = {}
    for (let i = 0; i < OPEN_FLAG_KEYS.length; i++) {
        const v = values[i]
        // Negative means "this platform has no such flag". Omit the key - this
        // is exactly what Node's `fs.constants` does on that platform, and a
        // key that silently carries another flag's number is worse than no key.
        if (typeof v === 'number' && v >= 0) {
            out[OPEN_FLAG_KEYS[i]] = v
        }
    }
    return out
}

export const constants: FsConstants = {
    ...buildOpenFlags(),
    ...POSIX_MODE_AND_ACCESS_CONSTANTS,
    COPYFILE_EXCL: 1,
    COPYFILE_FICLONE: 2,
    COPYFILE_FICLONE_FORCE: 4,
    // The O_* keys are added by the spread above, from the platform. The
    // assertion is needed because their presence cannot be checked statically -
    // which platform they come from is only known at runtime.
} as unknown as FsConstants;
export const FileProtectionKeys = NitroFileSystem.fileProtectionKeys;
export const bundleUri: string = NitroFileSystem.bundleUri;
const _bundleAssetHelpers = createBundleAssetHelpers(bundleUri);
export const toPlatformAssetUri = _bundleAssetHelpers.toPlatformAssetUri;
export const getBundleAssetUri = _bundleAssetHelpers.getBundleAssetUri;

function makeNodeError(code: string, message: string, Base: ErrorConstructor = Error): Error {
    const err = new Base(message) as NodeJS.ErrnoException;
    err.code = code;
    return err;
}

function makeEbadfError(syscall: string): Error {
    const err = new Error(`EBADF: bad file descriptor, ${syscall}`) as NodeJS.ErrnoException;
    err.errno = -9;
    err.code = 'EBADF';
    err.syscall = syscall;
    return err;
}

function formatReceivedFs(val: unknown): string {
    if (val === undefined) return 'undefined';
    if (val === null) return 'null';
    if (typeof val === 'string') return `type string ('${val}')`;
    if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint') return `type ${typeof val} (${String(val)})`;
    if (typeof val === 'symbol') return `type symbol (${String(val)})`;
    if (typeof val === 'function') return `function ${(val as any).name || ''}`.trim();
    const ctorName = (val as any)?.constructor?.name;
    return ctorName ? `an instance of ${ctorName}` : 'an instance of Object';
}

function validateFd(fd: unknown): number {
    if (typeof fd !== 'number') {
        throw makeNodeError('ERR_INVALID_ARG_TYPE', `The "fd" argument must be of type number. Received ${formatReceivedFs(fd)}`, TypeError);
    }
    if (!Number.isInteger(fd) || fd < 0 || fd > 2147483647) {
        throw makeNodeError('ERR_OUT_OF_RANGE', `The value of "fd" is out of range. It must be >= 0 && <= 2147483647. Received ${fd}`, RangeError);
    }
    return fd;
}

function ensureFdError(e: any, syscall: string): Error {
    if (e && typeof e === 'object' && typeof e.code === 'string' && e.code.length > 0) {
        return e;
    }
    return makeEbadfError(syscall);
}

function getDefaultDiskSpace(): StatFs {
    const candidates = [
        NitroFileSystem.documentDirectoryPath,
        NitroFileSystem.cachesDirectoryPath,
        '/',
    ].filter((p): p is string => Boolean(p));
    let lastErr: unknown;
    for (const candidate of candidates) {
        try {
            return NitroFileSystem.statfs(normalizePath(candidate));
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr ?? new Error('Unable to query disk space');
}

export const Paths: NitroPaths = {
    cache: NitroFileSystem.cachesDirectoryPath,
    document: NitroFileSystem.documentDirectoryPath,
    download: NitroFileSystem.downloadDirectoryPath,
    externalCache: NitroFileSystem.externalCachesDirectoryPath,
    external: NitroFileSystem.externalDirectoryPath,
    externalStorage: NitroFileSystem.externalStorageDirectoryPath,
    library: NitroFileSystem.libraryDirectoryPath,
    mainBundle: NitroFileSystem.mainBundlePath,
    pictures: NitroFileSystem.picturesDirectoryPath,
    temp: NitroFileSystem.temporaryDirectoryPath,
    bundleUri: NitroFileSystem.bundleUri,
    bundleAssetUri: _bundleAssetHelpers.bundleAssetUri,
    documentUri: toFileUri(NitroFileSystem.documentDirectoryPath),
    cacheUri: toFileUri(NitroFileSystem.cachesDirectoryPath),
    tempUri: toFileUri(NitroFileSystem.temporaryDirectoryPath),
} as NitroPaths;

Object.defineProperties(Paths, {
    availableDiskSpace: {
        enumerable: false,
        configurable: true,
        get(): number {
            return getDefaultDiskSpace().availableBytes;
        },
    },
    totalDiskSpace: {
        enumerable: false,
        configurable: true,
        get(): number {
            return getDefaultDiskSpace().totalBytes;
        },
    },
});

// --- Callback Types ---
type Callback<T = void> = (err: Error | null, result?: T) => void;
type ReadCallback = (err: Error | null, bytesRead?: number, buffer?: Buffer) => void;
type WriteCallback = (err: Error | null, bytesWritten?: number, buffer?: Buffer) => void;
type WriteStringCallback = (err: Error | null, bytesWritten?: number, str?: string) => void;
type StatsCallback = (err: Error | null, stats?: Stats | BigIntStats) => void;
type ReaddirCallback = (err: Error | null, files?: string[]) => void;
type MkdtempCallback = (err: Error | null, folder?: string) => void;
type ReadvCallback = (err: Error | null, bytesRead?: number, buffers?: ArrayBufferView[]) => void;
type WritevCallback = (err: Error | null, bytesWritten?: number, buffers?: ArrayBufferView[]) => void;

// --- Helper Functions ---
export function getFlags(flag: string | number | undefined): number {
    return getFlagsFromConstants(constants, flag);
}

function toUnixTimestamp(time: string | number | Date): number {
    if (time instanceof Date) {
        return time.getTime() / 1000.0;
    }
    if (typeof time === 'string') {
        const parsed = parseFloat(time);
        if (!isNaN(parsed)) return parsed;
        // Try Date Parse
        const d = Date.parse(time);
        if (!isNaN(d)) return d / 1000.0;
        return 0; // Or throw? Node throws.
    }
    if (typeof time === 'number') {
        return time; // Seconds
    }
    return 0;
}

// --- Implementation ---

export function openSync(path: PathLike, flags: string | number = 'r', mode: number = 0o666): number {
    validatePathLike(path);
    const flagsNum = getFlags(flags);
    const normalizedPath = normalizePath(path);
    const fd = NitroFileSystem.open(normalizedPath, flagsNum, mode);
    if (fd < 0) {
        // No longer hardcodes ENOENT: every failure used to be reported as
        // "ENOENT", even EACCES / EISDIR / EMFILE. `open` signals failure with
        // a negative return value rather than by throwing, so the errno is
        // picked up here from the native layer.
        throw nodeFsError('open', normalizedPath);
    }
    openFds.add(fd);
    return fd;
}

export function open(path: PathLike, flags: string | number, mode?: number | Callback<number>, callback?: Callback<number>): void {
    if (typeof mode === 'function') {
        callback = mode;
        mode = 0o666;
    }
    validatePathLike(path);
    const modeNum = mode as number || 0o666;
    const flagsNum = getFlags(flags);
    const normalizedPath = normalizePath(path);

    // Asynchronous implementation using setTimeout generally
    // But here we rely on the bridge. 
    // Since Nitro is sync by default (unless Promise), we wrap it.
    // Ideally, we should use a Thread or Promise in C++ for async.
    // For now, we simulate async with setTimeout around sync call.
    // TODO: Implement true async in C++ (Phase 3)

    // Basic stub for async
    setImmediate(() => {
        try {
            const fd = NitroFileSystem.open(normalizedPath, flagsNum, modeNum);
            if (fd < 0) {
                callback?.(nodeFsError('open', normalizedPath));
            } else {
                openFds.add(fd);
                callback?.(null, fd);
            }
        } catch (e: any) {
            callback?.(e);
        }
    });
}


const openFds = new Set<number>();

export function closeSync(fd: number): void {
    validateFd(fd);
    if (!openFds.has(fd) && fd > 2) {
        throw makeEbadfError('close');
    }
    openFds.delete(fd);
    try {
        NitroFileSystem.close(fd);
    } catch (e) {
        throw ensureFdError(e, 'close');
    }
}

export function close(fd: number, callback?: Callback): void {
    validateFd(fd);
    setImmediate(() => {
        try {
            closeSync(fd);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}

export function readSync(fd: number, buffer: Buffer | Uint8Array, offset?: number, length?: number, position?: number | null): number;
export function readSync(fd: number, options?: ReadOptions): number;
export function readSync(fd: number, bufferOrOptions?: Buffer | Uint8Array | ReadOptions, offset?: number, length?: number, position?: number | null): number {
    let buf: Buffer | Uint8Array;
    let off: number;
    let len: number;
    let pos: number;

    if (bufferOrOptions === undefined) {
        // read(fd) - allocate a buffer
        buf = Buffer.alloc(16384);
        off = 0;
        len = buf.length;
        pos = -1;
    } else if (bufferOrOptions instanceof Buffer || bufferOrOptions instanceof Uint8Array) {
        buf = bufferOrOptions;
        off = offset ?? 0;
        len = length ?? (buf.length - off);
        pos = position === null || position === undefined ? -1 : position;
    } else {
        // ReadOptions
        buf = bufferOrOptions.buffer ?? Buffer.alloc(16384);
        off = bufferOrOptions.offset ?? 0;
        len = bufferOrOptions.length ?? (buf.length - off);
        pos = bufferOrOptions.position === null || bufferOrOptions.position === undefined ? -1 : bufferOrOptions.position;
    }

    validateFd(fd);
    let bytesRead: number;
    try {
        bytesRead = NitroFileSystem.read(fd, buf.buffer as ArrayBuffer, (buf as any).byteOffset + off, len, pos);
    } catch (e) {
        throw ensureFdError(e, 'read');
    }
    if (bytesRead < 0) {
        throw makeEbadfError('read');
    }
    return bytesRead;
}

// Overload signatures for read()
export function read(fd: number, callback: ReadCallback): void;
export function read(fd: number, options: ReadOptions, callback: ReadCallback): void;
export function read(fd: number, buffer: Buffer | Uint8Array, callback: ReadCallback): void;
export function read(fd: number, buffer: Buffer | Uint8Array, offset: number, length: number, callback: ReadCallback): void;
export function read(fd: number, buffer: Buffer | Uint8Array, offset: number, length: number, position: number | null, callback: ReadCallback): void;
export function read(
    fd: number,
    bufferOrOptionsOrCallback?: Buffer | Uint8Array | ReadOptions | ReadCallback,
    offsetOrCallback?: number | ReadCallback,
    lengthOrCallback?: number | ReadCallback,
    positionOrCallback?: number | null | ReadCallback,
    callback?: ReadCallback
): void {
    let buf: Buffer | Uint8Array;
    let off: number;
    let len: number;
    let pos: number | null;
    let cb: ReadCallback;

    if (typeof bufferOrOptionsOrCallback === 'function') {
        // read(fd, callback)
        buf = Buffer.alloc(16384);
        off = 0;
        len = buf.length;
        pos = null;
        cb = bufferOrOptionsOrCallback;
    } else if (bufferOrOptionsOrCallback && !(bufferOrOptionsOrCallback instanceof Buffer) && !(bufferOrOptionsOrCallback instanceof Uint8Array)) {
        // read(fd, options, callback)
        const opts = bufferOrOptionsOrCallback as ReadOptions;
        buf = opts.buffer ?? Buffer.alloc(16384);
        off = opts.offset ?? 0;
        len = opts.length ?? (buf.length - off);
        pos = opts.position ?? null;
        cb = offsetOrCallback as ReadCallback;
    } else if (typeof offsetOrCallback === 'function') {
        // read(fd, buffer, callback)
        buf = bufferOrOptionsOrCallback as Buffer | Uint8Array;
        off = 0;
        len = buf.length;
        pos = null;
        cb = offsetOrCallback;
    } else if (typeof lengthOrCallback === 'function') {
        // read(fd, buffer, offset, callback)
        buf = bufferOrOptionsOrCallback as Buffer | Uint8Array;
        off = offsetOrCallback as number;
        len = buf.length - off;
        pos = null;
        cb = lengthOrCallback;
    } else if (typeof positionOrCallback === 'function') {
        // read(fd, buffer, offset, length, callback)
        buf = bufferOrOptionsOrCallback as Buffer | Uint8Array;
        off = offsetOrCallback as number;
        len = lengthOrCallback as number;
        pos = null;
        cb = positionOrCallback;
    } else {
        // read(fd, buffer, offset, length, position, callback)
        buf = bufferOrOptionsOrCallback as Buffer | Uint8Array;
        off = offsetOrCallback as number;
        len = lengthOrCallback as number;
        pos = positionOrCallback as number | null;
        cb = callback!;
    }

    setImmediate(() => {
        try {
            const bytesRead = readSync(fd, buf, off, len, pos);
            if (bytesRead < 0) {
                cb(makeEbadfError('read'), 0, buf as Buffer);
            } else {
                cb(null, bytesRead, buf as Buffer);
            }
        } catch (e: any) {
            cb(e, 0, buf as Buffer);
        }
    });
}

// Write with buffer
export function writeSync(fd: number, buffer: Buffer | Uint8Array, offset?: number, length?: number, position?: number | null): number;
// Write with string
export function writeSync(fd: number, string: string, position?: number | null, encoding?: BufferEncoding): number;
export function writeSync(fd: number, bufferOrString: Buffer | Uint8Array | string, offsetOrPosition?: number | null, lengthOrEncoding?: number | BufferEncoding, position?: number | null): number {
    validateFd(fd);
    let bytesWritten: number;
    try {
        if (typeof bufferOrString === 'string') {
            const encoding = (typeof lengthOrEncoding === 'string' ? lengthOrEncoding : 'utf8') as BufferEncoding;
            const buf = Buffer.from(bufferOrString, encoding);
            const pos = offsetOrPosition === null || offsetOrPosition === undefined ? -1 : offsetOrPosition;
            bytesWritten = NitroFileSystem.write(fd, buf.buffer, buf.byteOffset, buf.length, pos);
        } else {
            const buf = bufferOrString instanceof Buffer ? bufferOrString : Buffer.from(bufferOrString);
            const off = (offsetOrPosition as number) || 0;
            const len = (typeof lengthOrEncoding === 'number' ? lengthOrEncoding : undefined) || (buf.length - off);
            const pos = position === null || position === undefined ? -1 : position;
            bytesWritten = NitroFileSystem.write(fd, buf.buffer, buf.byteOffset + off, len, pos);
        }
    } catch (e) {
        throw ensureFdError(e, 'write');
    }
    if (bytesWritten < 0) {
        throw makeEbadfError('write');
    }
    return bytesWritten;
}

// Overload signatures for write()
export function write(fd: number, buffer: Buffer | Uint8Array, callback: WriteCallback): void;
export function write(fd: number, buffer: Buffer | Uint8Array, offset: number, callback: WriteCallback): void;
export function write(fd: number, buffer: Buffer | Uint8Array, offset: number, length: number, callback: WriteCallback): void;
export function write(fd: number, buffer: Buffer | Uint8Array, offset: number, length: number, position: number | null, callback: WriteCallback): void;
export function write(fd: number, string: string, callback: WriteStringCallback): void;
export function write(fd: number, string: string, position: number | null, callback: WriteStringCallback): void;
export function write(fd: number, string: string, position: number | null, encoding: BufferEncoding, callback: WriteStringCallback): void;
export function write(
    fd: number,
    bufferOrString: Buffer | Uint8Array | string,
    offsetOrPositionOrCallback?: number | null | WriteCallback | WriteStringCallback,
    lengthOrEncodingOrCallback?: number | BufferEncoding | WriteCallback | WriteStringCallback,
    positionOrCallback?: number | null | WriteCallback | WriteStringCallback,
    callback?: WriteCallback | WriteStringCallback
): void {
    let buf: Buffer;
    let off: number;
    let len: number;
    let pos: number | null;
    let cb: WriteCallback | WriteStringCallback;
    let isString = typeof bufferOrString === 'string';

    if (isString) {
        // String write
        const str = bufferOrString as string;
        if (typeof offsetOrPositionOrCallback === 'function') {
            // write(fd, string, callback)
            buf = Buffer.from(str, 'utf8');
            pos = null;
            cb = offsetOrPositionOrCallback;
        } else if (typeof lengthOrEncodingOrCallback === 'function') {
            // write(fd, string, position, callback)
            buf = Buffer.from(str, 'utf8');
            pos = offsetOrPositionOrCallback as number | null;
            cb = lengthOrEncodingOrCallback;
        } else if (typeof positionOrCallback === 'function') {
            // write(fd, string, position, encoding, callback)
            const encoding = (lengthOrEncodingOrCallback as BufferEncoding) || 'utf8';
            buf = Buffer.from(str, encoding);
            pos = offsetOrPositionOrCallback as number | null;
            cb = positionOrCallback;
        } else {
            buf = Buffer.from(str, 'utf8');
            pos = null;
            cb = callback!;
        }
        off = 0;
        len = buf.length;
    } else {
        // Buffer write
        const buffer = bufferOrString as Buffer | Uint8Array;
        buf = buffer instanceof Buffer ? buffer : Buffer.from(buffer);

        if (typeof offsetOrPositionOrCallback === 'function') {
            // write(fd, buffer, callback)
            off = 0;
            len = buf.length;
            pos = null;
            cb = offsetOrPositionOrCallback;
        } else if (typeof lengthOrEncodingOrCallback === 'function') {
            // write(fd, buffer, offset, callback)
            off = offsetOrPositionOrCallback as number;
            len = buf.length - off;
            pos = null;
            cb = lengthOrEncodingOrCallback as WriteCallback;
        } else if (typeof positionOrCallback === 'function') {
            // write(fd, buffer, offset, length, callback)
            off = offsetOrPositionOrCallback as number;
            len = lengthOrEncodingOrCallback as number;
            pos = null;
            cb = positionOrCallback as WriteCallback;
        } else {
            // write(fd, buffer, offset, length, position, callback)
            off = (offsetOrPositionOrCallback as number) ?? 0;
            len = (lengthOrEncodingOrCallback as number) ?? buf.length;
            pos = positionOrCallback as number | null;
            cb = callback!;
        }
    }

    setImmediate(() => {
        try {
            const bytesWritten = writeSync(fd, buf, off, len, pos);
            if (bytesWritten < 0) {
                (cb as WriteCallback)(new Error("Write failed"));
            } else {
                if (isString) {
                    (cb as WriteStringCallback)(null, bytesWritten, bufferOrString as string);
                } else {
                    (cb as WriteCallback)(null, bytesWritten, buf);
                }
            }
        } catch (e: any) {
            (cb as WriteCallback)(e);
        }
    });
}

// Stat with options
export function statSync(path: PathLike, options?: StatOptions): Stats | BigIntStats {
    const normalizedPath = normalizePath(path);
    try {
        const stats = NitroFileSystem.stat(normalizedPath);
        if (options?.bigint) {
            return new BigIntStats(stats);
        }
        return new Stats(stats);
    } catch (e) {
        // Used to discard the real error and throw a hardcoded ENOENT, so every
        // stat failure claimed the path did not exist. NitroFileSystem.stat
        // already carries the errno; just let it through.
        throw e;
    }
}

export function stat(path: PathLike, callback: StatsCallback): void;
export function stat(path: PathLike, options: StatOptions, callback: StatsCallback): void;
export function stat(path: PathLike, optionsOrCallback: StatOptions | StatsCallback, callback?: StatsCallback): void {
    let options: StatOptions | undefined;
    let cb: StatsCallback;

    if (typeof optionsOrCallback === 'function') {
        cb = optionsOrCallback;
    } else {
        options = optionsOrCallback;
        cb = callback!;
    }

    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            const res = statSync(normalizedPath, options);
            cb(null, res);
        } catch (e: any) {
            cb(e);
        }
    });
}


export function lstatSync(path: PathLike, options?: StatOptions): Stats | BigIntStats {
    const normalizedPath = normalizePath(path);
    try {
        const stats = NitroFileSystem.lstat(normalizedPath);
        if (options?.bigint) {
            return new BigIntStats(stats);
        }
        return new Stats(stats);
    } catch (e) {
        // See statSync: the real error carries the errno, don't replace it.
        throw e;
    }
}

export function lstat(path: PathLike, callback: StatsCallback): void;
export function lstat(path: PathLike, options: StatOptions, callback: StatsCallback): void;
export function lstat(path: PathLike, optionsOrCallback: StatOptions | StatsCallback, callback?: StatsCallback): void {
    let options: StatOptions | undefined;
    let cb: StatsCallback;

    if (typeof optionsOrCallback === 'function') {
        cb = optionsOrCallback;
    } else {
        options = optionsOrCallback;
        cb = callback!;
    }

    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            const res = lstatSync(normalizedPath, options);
            cb(null, res);
        } catch (e: any) {
            cb(e);
        }
    });
}


export function fstatSync(fd: number, options?: StatOptions): Stats | BigIntStats {
    validateFd(fd);
    try {
        const stats = NitroFileSystem.fstat(fd);
        if (options?.bigint) {
            return new BigIntStats(stats);
        }
        return new Stats(stats);
    } catch (e) {
        throw ensureFdError(e, 'fstat');
    }
}

export function fstat(fd: number, callback: StatsCallback): void;
export function fstat(fd: number, options: StatOptions, callback: StatsCallback): void;
export function fstat(fd: number, optionsOrCallback: StatOptions | StatsCallback, callback?: StatsCallback): void {
    let options: StatOptions | undefined;
    let cb: StatsCallback;

    if (typeof optionsOrCallback === 'function') {
        cb = optionsOrCallback;
    } else {
        options = optionsOrCallback;
        cb = callback!;
    }

    setImmediate(() => {
        try {
            const res = fstatSync(fd, options);
            cb(null, res);
        } catch (e: any) {
            cb(e);
        }
    });
}

export function statfsSync(path?: PathLike): StatFs;
export function statfsSync(path: PathLike, options: { bigint: true }): BigIntStatFs;
export function statfsSync(path: PathLike, options?: StatOptions): StatFs | BigIntStatFs;
export function statfsSync(path: PathLike = Paths.document || '/', options?: StatOptions): StatFs | BigIntStatFs {
    validatePathLike(path);
    const normalizedPath = normalizePath(path);
    const raw = NitroFileSystem.statfs(normalizedPath);
    const res = new StatFs(
        raw.type,
        raw.bsize,
        raw.blocks,
        raw.bfree,
        raw.bavail,
        raw.files,
        raw.ffree,
        raw.totalBytes,
        raw.availableBytes,
        raw.freeBytes
    );
    if (options?.bigint) {
        return toBigIntStatFs(res);
    }
    return res;
}

export function statfs(callback: Callback<StatFs>): void;
export function statfs(path: PathLike, callback: Callback<StatFs>): void;
export function statfs(path: PathLike, options: { bigint: true }, callback: Callback<BigIntStatFs>): void;
export function statfs(path: PathLike, options: StatOptions, callback: Callback<StatFs | BigIntStatFs>): void;
export function statfs(
    pathOrCallback: PathLike | Callback<StatFs>,
    optionsOrCallback?: StatOptions | Callback<StatFs> | Callback<BigIntStatFs> | Callback<StatFs | BigIntStatFs>,
    callback?: Callback<any>
): void {
    let targetPath: PathLike;
    let options: StatOptions | undefined;
    let cb: Callback<any>;

    if (typeof pathOrCallback === 'function') {
        targetPath = Paths.document || '/';
        cb = pathOrCallback;
    } else if (typeof optionsOrCallback === 'function') {
        targetPath = pathOrCallback;
        cb = optionsOrCallback;
    } else {
        targetPath = pathOrCallback;
        options = optionsOrCallback;
        cb = callback!;
    }

    const normalizedPath = normalizePath(targetPath);
    setImmediate(() => {
        try {
            const res = statfsSync(normalizedPath, options);
            cb(null, res);
        } catch (e: any) {
            cb(e);
        }
    });
}

export function hashFileSync(path: PathLike, algorithm: HashAlgorithm = 'md5'): string {
    return NitroFileSystem.hashFileSync(normalizePath(path), algorithm);
}

function findFirstMissingDir(targetPath: string): string | undefined {
    const clean = targetPath.length > 1 ? targetPath.replace(/\/+$/, '') : targetPath;
    if (!clean) return undefined;
    const parts: string[] = [];
    let cur = clean;
    while (cur && cur !== '/' && cur !== '.') {
        parts.push(cur);
        const idx = cur.lastIndexOf('/');
        if (idx <= 0) break;
        cur = cur.slice(0, idx);
    }
    let firstMissing: string | undefined;
    for (let i = parts.length - 1; i >= 0; i--) {
        if (!existsSync(parts[i])) {
            firstMissing = parts[i];
            break;
        }
    }
    return firstMissing;
}

export function mkdirSync(path: PathLike, options?: { recursive?: boolean; mode?: number } | number): string | undefined {
    let mode = 0o777;
    let recursive = false;

    if (typeof options === 'number') {
        mode = options;
    } else if (typeof options === 'object' && options !== null) {
        mode = options.mode ?? mode;
        recursive = options.recursive || false;
    }

    const normalizedPath = normalizePath(path);
    const firstCreated = recursive ? findFirstMissingDir(normalizedPath) : undefined;
    NitroFileSystem.mkdir(normalizedPath, mode, recursive);
    return firstCreated;
}

export function mkdir(path: PathLike, options?: { recursive?: boolean; mode?: number } | number | Callback, callback?: Callback): void {
    if (typeof options === 'function') {
        callback = options;
        options = undefined;
    }

    let mode = 0o777;
    let recursive = false;

    if (typeof options === 'number') {
        mode = options;
    } else if (typeof options === 'object') {
        mode = options.mode || mode;
        recursive = options.recursive || false;
    }

    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            mkdirSync(normalizedPath, { mode, recursive });
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}

export function rmdirSync(path: PathLike, options?: RmdirOptions): void {
    const normalizedPath = normalizePath(path);
    if (options?.recursive) {
        // Use rm for recursive deletion
        NitroFileSystem.rm(normalizedPath, true);
    } else {
        NitroFileSystem.rmdir(normalizedPath);
    }
}

export function rmdir(path: PathLike, callback?: Callback): void;
export function rmdir(path: PathLike, options: RmdirOptions, callback?: Callback): void;
export function rmdir(path: PathLike, optionsOrCallback?: RmdirOptions | Callback, callback?: Callback): void {
    let options: RmdirOptions | undefined;
    let cb: Callback | undefined;

    if (typeof optionsOrCallback === 'function') {
        cb = optionsOrCallback;
    } else {
        options = optionsOrCallback;
        cb = callback;
    }

    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            rmdirSync(normalizedPath, options);
            cb?.(null);
        } catch (e: any) {
            cb?.(e);
        }
    });
}




export function unlinkSync(path: PathLike): void {
    const normalizedPath = normalizePath(path);
    NitroFileSystem.unlink(normalizedPath);
}

export function unlink(path: PathLike, callback?: Callback): void {
    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            unlinkSync(normalizedPath);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}


export function renameSync(oldPath: PathLike, newPath: PathLike): void {
    const normalizedOldPath = normalizePath(oldPath);
    const normalizedNewPath = normalizePath(newPath);
    NitroFileSystem.rename(normalizedOldPath, normalizedNewPath);
}

export function rename(oldPath: PathLike, newPath: PathLike, callback?: Callback): void {
    const normalizedOldPath = normalizePath(oldPath);
    const normalizedNewPath = normalizePath(newPath);
    setImmediate(() => {
        try {
            renameSync(normalizedOldPath, normalizedNewPath);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}

// --- Picker APIs ---

export async function pickFiles(options: FilePickerOptions = {}): Promise<PickedFile[]> {
    return NitroFileSystem.pickFiles(options);
}

export async function pickDirectory(options: DirectoryPickerOptions = {}): Promise<PickedDirectory> {
    return NitroFileSystem.pickDirectory(options);
}


export function copyFileSync(src: PathLike, dest: PathLike, flags: number = 0): void {
    validatePathLike(src, 'src');
    validatePathLike(dest, 'dest');
    const normalizedSrc = normalizePath(src);
    const normalizedDest = normalizePath(dest);
    if ((flags & 1) !== 0 && existsSync(normalizedDest)) {
        const err = new Error(`EEXIST: file already exists, copyfile '${normalizedSrc}' -> '${normalizedDest}'`) as NodeJS.ErrnoException & { dest?: string };
        err.errno = -17;
        err.code = 'EEXIST';
        err.syscall = 'copyfile';
        err.path = normalizedSrc;
        err.dest = normalizedDest;
        throw err;
    }
    NitroFileSystem.copyFile(normalizedSrc, normalizedDest, flags);
}

export function copyFile(src: PathLike, dest: PathLike, flags: number | Callback, callback?: Callback): void {
    if (typeof flags === 'function') {
        callback = flags;
        flags = 0;
    }
    validatePathLike(src, 'src');
    validatePathLike(dest, 'dest');
    const f = flags as number || 0;
    const normalizedSrc = normalizePath(src);
    const normalizedDest = normalizePath(dest);
    setImmediate(() => {
        try {
            copyFileSync(normalizedSrc, normalizedDest, f);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}

function normalizeCpOptions(options?: CpOptions) {
    const recursive = options?.recursive || false;
    const force = options?.force !== undefined ? options.force : true;
    const dereference = options?.dereference || false;
    const errorOnExist = options?.errorOnExist || false;
    const preserveTimestamps = options?.preserveTimestamps || false;
    const mode = options?.mode ?? 0;
    if (typeof mode !== 'number' || !Number.isInteger(mode)) {
        throw makeNodeError('ERR_INVALID_ARG_TYPE', `The "options.mode" property must be of type number. Received ${formatReceivedFs(mode)}`, TypeError);
    }
    const filter = options?.filter;
    if (filter !== undefined && typeof filter !== 'function') {
        throw makeNodeError('ERR_INVALID_ARG_TYPE', `The "options.filter" property must be of type function. Received ${formatReceivedFs(filter)}`, TypeError);
    }
    const excludePatterns = options?.excludePatterns ?? [];
    if (!Array.isArray(excludePatterns)) {
        throw makeNodeError('ERR_INVALID_ARG_TYPE', `The "options.excludePatterns" property must be an instance of Array. Received ${formatReceivedFs(excludePatterns)}`, TypeError);
    }
    for (const pat of excludePatterns) {
        if (typeof pat !== 'string') {
            throw makeNodeError('ERR_INVALID_ARG_TYPE', `Each entry in "options.excludePatterns" must be of type string. Received ${formatReceivedFs(pat)}`, TypeError);
        }
    }
    return { recursive, force, dereference, errorOnExist, preserveTimestamps, mode, excludePatterns, filter };
}

function matchesCpExclude(relPath: string, patterns: RegExp[], rawPatterns: string[]): boolean {
    if (patterns.length === 0 || !relPath) return false;
    const slashIdx = relPath.lastIndexOf('/');
    const baseName = slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath;
    for (let i = 0; i < patterns.length; i++) {
        if (patterns[i].test(relPath)) return true;
        if (!rawPatterns[i].includes('/') && patterns[i].test(baseName)) return true;
    }
    return false;
}

async function cpAsyncWithFilter(
    src: string,
    dest: string,
    opts: ReturnType<typeof normalizeCpOptions>
): Promise<void> {
    const { recursive, force, dereference, errorOnExist, preserveTimestamps, mode, excludePatterns, filter } = opts;
    if (!filter) {
        NitroFileSystem.cp(src, dest, recursive, force, dereference, errorOnExist, preserveTimestamps, mode, excludePatterns, undefined);
        return;
    }

    const excl = (mode & (constants as any).COPYFILE_EXCL) !== 0;
    const compiledExcludes = excludePatterns.map((p) => globToRegex(p.replace(/\\/g, '/')));

    const srcStat = dereference ? statSync(src) : lstatSync(src);
    const destExists = existsSync(dest);
    if (destExists && !force) {
        if (errorOnExist) {
            const err = new Error(`EEXIST: file already exists, cp '${src}' -> '${dest}'`) as NodeJS.ErrnoException & { dest?: string };
            err.errno = -17;
            err.code = 'EEXIST';
            err.syscall = 'cp';
            err.path = src;
            err.dest = dest;
            throw err;
        }
        return;
    }

    const applyTimestamps = (target: string, st: Stats | BigIntStats) => {
        if (!preserveTimestamps) return;
        try {
            utimesSync(target, Number(st.atimeMs) / 1000, Number(st.mtimeMs) / 1000);
        } catch {
            // Best-effort matching native cp behavior
        }
    };

    const copyEntry = async (curSrc: string, curDest: string, relPath: string): Promise<void> => {
        if (relPath && matchesCpExclude(relPath, compiledExcludes, excludePatterns)) {
            return;
        }
        const allowed = await filter(curSrc, curDest);
        if (!allowed) {
            return;
        }

        const st = dereference ? statSync(curSrc) : lstatSync(curSrc);
        if (st.isDirectory()) {
            if (!recursive) {
                const err = new Error(`EISDIR: illegal operation on a directory, cp '${curSrc}'`) as NodeJS.ErrnoException;
                err.errno = -21;
                err.code = 'EISDIR';
                err.syscall = 'cp';
                err.path = curSrc;
                throw err;
            }
            mkdirSync(curDest, { recursive: true });
            const entries = readdirSync(curSrc) as string[];
            for (const name of entries) {
                const nextSrc = `${curSrc}/${name}`;
                const nextDest = `${curDest}/${name}`;
                const nextRel = relPath ? `${relPath}/${name}` : name;
                await copyEntry(nextSrc, nextDest, nextRel);
            }
            return;
        }

        const lastSlash = curDest.lastIndexOf('/');
        if (lastSlash > 0) {
            mkdirSync(curDest.slice(0, lastSlash), { recursive: true });
        }
        const targetExists = existsSync(curDest);
        if (targetExists && !force) {
            if (errorOnExist) {
                const err = new Error(`EEXIST: file already exists, cp '${curSrc}' -> '${curDest}'`) as NodeJS.ErrnoException & { dest?: string };
                err.errno = -17;
                err.code = 'EEXIST';
                err.syscall = 'cp';
                err.path = curSrc;
                err.dest = curDest;
                throw err;
            }
            return;
        }
        if (excl && targetExists) {
            const err = new Error(`EEXIST: file already exists, cp '${curSrc}' -> '${curDest}'`) as NodeJS.ErrnoException & { dest?: string };
            err.errno = -17;
            err.code = 'EEXIST';
            err.syscall = 'cp';
            err.path = curSrc;
            err.dest = curDest;
            throw err;
        }
        copyFileSync(curSrc, curDest, mode);
        applyTimestamps(curDest, st);
    };

    if (srcStat.isDirectory() && !recursive) {
        const err = new Error(`EISDIR: illegal operation on a directory, cp '${src}'`) as NodeJS.ErrnoException;
        err.errno = -21;
        err.code = 'EISDIR';
        err.syscall = 'cp';
        err.path = src;
        throw err;
    }

    await copyEntry(src, dest, '');
}

export function cpSync(src: PathLike, dest: PathLike, options?: CpOptions): void {
    validatePathLike(src, 'src');
    validatePathLike(dest, 'dest');
    const normalizedSrc = normalizePath(src);
    const normalizedDest = normalizePath(dest);
    const { recursive, force, dereference, errorOnExist, preserveTimestamps, mode, excludePatterns, filter } = normalizeCpOptions(options);
    const syncFilter = filter
        ? ((entrySrc: string, entryDest: string): boolean => Boolean(filter(entrySrc, entryDest)))
        : undefined;
    NitroFileSystem.cp(normalizedSrc, normalizedDest, recursive, force, dereference, errorOnExist, preserveTimestamps, mode, excludePatterns, syncFilter);
}

export function cp(src: PathLike, dest: PathLike, options?: CpOptions | Callback, callback?: Callback): void {
    if (typeof options === 'function') {
        callback = options;
        options = undefined;
    }
    validatePathLike(src, 'src');
    validatePathLike(dest, 'dest');
    const normalizedSrc = normalizePath(src);
    const normalizedDest = normalizePath(dest);
    const opts = normalizeCpOptions(options as CpOptions | undefined);
    setImmediate(() => {
        cpAsyncWithFilter(normalizedSrc, normalizedDest, opts)
            .then(() => callback?.(null))
            .catch((e: any) => callback?.(e));
    });
}

// --- Phase 1: Basic Operations ---

function validateAccessMode(mode: unknown): number {
    if (mode === undefined || mode === null) return constants.F_OK;
    if (typeof mode !== 'number' || !Number.isInteger(mode)) {
        throw makeNodeError('ERR_INVALID_ARG_TYPE', 'mode must be int32 or null/undefined', TypeError);
    }
    if (mode < 0 || mode > 7) {
        throw makeNodeError('ERR_OUT_OF_RANGE', `The value of "mode" is out of range. It must be an integer >= 0 && <= 7. Received ${mode}`, RangeError);
    }
    return mode;
}

function parseFileMode(mode: unknown): number {
    if (typeof mode === 'number') {
        if (!Number.isInteger(mode) || mode < 0 || mode > 0xffffffff) {
            throw makeNodeError('ERR_INVALID_ARG_VALUE', `The argument 'mode' must be a 32-bit unsigned integer or an octal string. Received ${mode}`, RangeError);
        }
        return mode;
    }
    if (typeof mode === 'string') {
        if (!/^[0-7]+$/.test(mode)) {
            throw makeNodeError('ERR_INVALID_ARG_VALUE', `The argument 'mode' must be a 32-bit unsigned integer or an octal string. Received '${mode}'`, TypeError);
        }
        return parseInt(mode, 8);
    }
    throw makeNodeError('ERR_INVALID_ARG_TYPE', `The "mode" argument must be of type number or string. Received type ${typeof mode}`, TypeError);
}

function validatePathLike(path: unknown, name = 'path'): void {
    if (typeof path === 'string' || Buffer.isBuffer(path) || (typeof path === 'object' && path instanceof URL)) {
        return;
    }
    throw makeNodeError('ERR_INVALID_ARG_TYPE', `The "${name}" argument must be of type string or an instance of Buffer or URL. Received ${formatReceivedFs(path)}`, TypeError);
}

export function accessSync(path: PathLike, mode: number = constants.F_OK): void {
    validatePathLike(path);
    const validMode = validateAccessMode(mode);
    const normalizedPath = normalizePath(path);
    NitroFileSystem.access(normalizedPath, validMode);
}

export function access(path: PathLike, mode: number | Callback, callback?: Callback): void {
    if (typeof mode === 'function') {
        callback = mode;
        mode = constants.F_OK;
    }
    validatePathLike(path);
    const m = validateAccessMode(mode);
    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            accessSync(normalizedPath, m);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}


export function truncateSync(path: PathLike, len: number = 0): void {
    const normalizedPath = normalizePath(path);
    NitroFileSystem.truncate(normalizedPath, len);
}

export function truncate(path: PathLike, len: number | Callback, callback?: Callback): void {
    if (typeof len === 'function') {
        callback = len;
        len = 0;
    }
    const l = len as number || 0;
    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            truncateSync(normalizedPath, l);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}

export function ftruncateSync(fd: number, len: number = 0): void {
    validateFd(fd);
    try {
        NitroFileSystem.ftruncate(fd, len);
    } catch (e) {
        throw ensureFdError(e, 'ftruncate');
    }
}

export function ftruncate(fd: number, len: number | Callback, callback?: Callback): void {
    if (typeof len === 'function') {
        callback = len;
        len = 0;
    }
    validateFd(fd);
    const l = len as number || 0;
    setImmediate(() => {
        try {
            ftruncateSync(fd, l);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}

export function fsyncSync(fd: number): void {
    validateFd(fd);
    try {
        NitroFileSystem.fsync(fd);
    } catch (e) {
        throw ensureFdError(e, 'fsync');
    }
}

export function fsync(fd: number, callback: Callback): void {
    validateFd(fd);
    setImmediate(() => {
        try {
            fsyncSync(fd);
            callback(null);
        } catch (e: any) {
            callback(e);
        }
    });
}

// --- Phase 2: Permissions & Timestamps ---

export function chmodSync(path: PathLike, mode: number): void {
    validatePathLike(path);
    const parsedMode = parseFileMode(mode);
    const normalizedPath = normalizePath(path);
    NitroFileSystem.chmod(normalizedPath, parsedMode);
}

export function chmod(path: PathLike, mode: number, callback?: Callback): void {
    validatePathLike(path);
    const parsedMode = parseFileMode(mode);
    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            chmodSync(normalizedPath, parsedMode);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}


export function lchmodSync(path: PathLike, mode: number): void {
    const normalizedPath = normalizePath(path);
    NitroFileSystem.lchmod(normalizedPath, mode);
}

export function lchmod(path: PathLike, mode: number, callback?: Callback): void {
    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            lchmodSync(normalizedPath, mode);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}

export function fchmodSync(fd: number, mode: number): void {
    validateFd(fd);
    const parsedMode = parseFileMode(mode);
    try {
        NitroFileSystem.fchmod(fd, parsedMode);
    } catch (e) {
        throw ensureFdError(e, 'fchmod');
    }
}

export function fchmod(fd: number, mode: number, callback?: Callback): void {
    validateFd(fd);
    const parsedMode = parseFileMode(mode);
    setImmediate(() => {
        try {
            fchmodSync(fd, parsedMode);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}

function validateUidGid(val: unknown, name: string): void {
    if (typeof val !== 'number' || !Number.isInteger(val)) {
        throw makeNodeError('ERR_INVALID_ARG_TYPE', `The "${name}" argument must be of type number. Received ${formatReceivedFs(val)}`, TypeError);
    }
}

export function chownSync(path: PathLike, uid: number, gid: number): void {
    validatePathLike(path);
    validateUidGid(uid, 'uid');
    validateUidGid(gid, 'gid');
    const normalizedPath = normalizePath(path);
    NitroFileSystem.chown(normalizedPath, uid, gid);
}

export function chown(path: PathLike, uid: number, gid: number, callback?: Callback): void {
    validatePathLike(path);
    validateUidGid(uid, 'uid');
    validateUidGid(gid, 'gid');
    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            chownSync(normalizedPath, uid, gid);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}

export function fchownSync(fd: number, uid: number, gid: number): void {
    validateFd(fd);
    try {
        NitroFileSystem.fchown(fd, uid, gid);
    } catch (e) {
        throw ensureFdError(e, 'fchown');
    }
}

export function fchown(fd: number, uid: number, gid: number, callback?: Callback): void {
    setImmediate(() => {
        try {
            fchownSync(fd, uid, gid);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}

export function lchownSync(path: PathLike, uid: number, gid: number): void {
    const normalizedPath = normalizePath(path);
    NitroFileSystem.lchown(normalizedPath, uid, gid);
}

export function lchown(path: PathLike, uid: number, gid: number, callback?: Callback): void {
    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            lchownSync(normalizedPath, uid, gid);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}


export function utimesSync(path: PathLike, atime: string | number | Date, mtime: string | number | Date): void {
    const normalizedPath = normalizePath(path);
    NitroFileSystem.utimes(normalizedPath, toUnixTimestamp(atime), toUnixTimestamp(mtime));
}

export function utimes(path: PathLike, atime: string | number | Date, mtime: string | number | Date, callback?: Callback): void {
    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            utimesSync(normalizedPath, atime, mtime);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}


export function lutimesSync(path: PathLike, atime: string | number | Date, mtime: string | number | Date): void {
    const normalizedPath = normalizePath(path);
    NitroFileSystem.lutimes(normalizedPath, toUnixTimestamp(atime), toUnixTimestamp(mtime));
}

export function lutimes(path: PathLike, atime: string | number | Date, mtime: string | number | Date, callback?: Callback): void {
    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            lutimesSync(normalizedPath, atime, mtime);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}

export function futimesSync(fd: number, atime: string | number | Date, mtime: string | number | Date): void {
    validateFd(fd);
    try {
        NitroFileSystem.futimes(fd, toUnixTimestamp(atime), toUnixTimestamp(mtime));
    } catch (e) {
        throw ensureFdError(e, 'futime');
    }
}

export function futimes(fd: number, atime: string | number | Date, mtime: string | number | Date, callback?: Callback): void {
    setImmediate(() => {
        try {
            futimesSync(fd, atime, mtime);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}

// --- Phase 3: Links ---

export function linkSync(existingPath: PathLike, newPath: PathLike): void {
    const normalizedExistingPath = normalizePath(existingPath);
    const normalizedNewPath = normalizePath(newPath);
    NitroFileSystem.link(normalizedExistingPath, normalizedNewPath);
}

export function link(existingPath: PathLike, newPath: PathLike, callback?: Callback): void {
    const normalizedExistingPath = normalizePath(existingPath);
    const normalizedNewPath = normalizePath(newPath);
    setImmediate(() => {
        try {
            linkSync(normalizedExistingPath, normalizedNewPath);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}

export function symlinkSync(target: PathLike, path: PathLike, type?: string): void {
    const normalizedTarget = normalizePath(target);
    const normalizedPath = normalizePath(path);
    // type argument is ignored on posix usually, and we only support posix for now
    NitroFileSystem.symlink(normalizedTarget, normalizedPath);
}

export function symlink(target: PathLike, path: PathLike, type?: string | Callback, callback?: Callback): void {
    if (typeof type === 'function') {
        callback = type;
        type = undefined;
    }
    const normalizedTarget = normalizePath(target);
    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            symlinkSync(normalizedTarget, normalizedPath, type as string);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}


export function readlinkSync(path: PathLike, options?: { encoding?: string } | string): string {
    const normalizedPath = normalizePath(path);
    return NitroFileSystem.readlink(normalizedPath);
}

export function readlink(path: PathLike, options?: { encoding?: string } | string | Callback<string>, callback?: Callback<string>): void {
    if (typeof options === 'function') {
        callback = options;
        options = undefined;
    }
    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            const res = readlinkSync(normalizedPath, options as any);
            callback?.(null, res);
        } catch (e: any) {
            callback?.(e);
        }
    });
}


export function realpathSync(path: PathLike, options?: { encoding?: string } | string): string {
    const normalizedPath = normalizePath(path);
    return NitroFileSystem.realpath(normalizedPath);
}
(realpathSync as any).native = realpathSync;

export function realpath(path: PathLike, options?: { encoding?: string } | string | Callback<string>, callback?: Callback<string>): void {
    if (typeof options === 'function') {
        callback = options;
        options = undefined;
    }
    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            const res = realpathSync(normalizedPath, options as any);
            callback?.(null, res);
        } catch (e: any) {
            callback?.(e);
        }
    });
}
(realpath as any).native = realpath;

// --- Phase 4: Modern Features ---

export function mkdtempSync(prefix: string, options?: any): string {
    // options (encoding) ignored for now
    return NitroFileSystem.mkdtemp(prefix);
}

export function mkdtemp(prefix: string, options?: any | Callback<string>, callback?: Callback<string>): void {
    if (typeof options === 'function') {
        callback = options;
        options = undefined;
    }
    setImmediate(() => {
        try {
            const res = mkdtempSync(prefix, options);
            callback?.(null, res);
        } catch (e: any) {
            callback?.(e);
        }
    });
}


export function rmSync(path: PathLike, options?: RmOptions): void {
    validatePathLike(path);
    const normalizedPath = normalizePath(path);
    const recursive = options?.recursive || false;
    try {
        NitroFileSystem.rm(normalizedPath, recursive);
    } catch (e: any) {
        if (options?.force && e && e.code === 'ENOENT') {
            return;
        }
        throw e;
    }
}

export function rm(path: PathLike, options?: RmOptions | Callback, callback?: Callback): void {
    if (typeof options === 'function') {
        callback = options;
        options = undefined;
    }
    validatePathLike(path);
    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            rmSync(normalizedPath, options as RmOptions);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}

// --- Vector I/O (readv/writev) ---

export function readvSync(fd: number, buffers: ArrayBufferView[], position?: number | null): number {
    validateFd(fd);
    const pos = position === null || position === undefined ? -1 : position;

    // Convert ArrayBufferViews to ArrayBuffers for native call
    const arrayBuffers: ArrayBuffer[] = buffers.map(buf => {
        if (buf instanceof Buffer) {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
        }
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    });

    let totalRead: number;
    try {
        totalRead = NitroFileSystem.readv(fd, arrayBuffers, pos);
    } catch (e) {
        throw ensureFdError(e, 'read');
    }
    if (totalRead < 0) {
        throw makeEbadfError('read');
    }

    // Copy data back to original buffers (native writes to sliced copies)
    let offset = 0;
    for (let i = 0; i < buffers.length && offset < totalRead; i++) {
        const buf = buffers[i];
        const src = new Uint8Array(arrayBuffers[i]);
        const dst = buf instanceof Buffer ? buf : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        const copyLen = Math.min(dst.length, totalRead - offset);
        (dst as Uint8Array).set(src.subarray(0, copyLen));
        offset += copyLen;
    }

    return totalRead;
}

export function readv(fd: number, buffers: ArrayBufferView[], callback: ReadvCallback): void;
export function readv(fd: number, buffers: ArrayBufferView[], position: number | null, callback: ReadvCallback): void;
export function readv(fd: number, buffers: ArrayBufferView[], positionOrCallback: number | null | ReadvCallback, callback?: ReadvCallback): void {
    let position: number | null;
    let cb: ReadvCallback;

    if (typeof positionOrCallback === 'function') {
        position = null;
        cb = positionOrCallback;
    } else {
        position = positionOrCallback;
        cb = callback!;
    }

    setImmediate(() => {
        try {
            const bytesRead = readvSync(fd, buffers, position);
            cb(null, bytesRead, buffers);
        } catch (e: any) {
            cb(e, 0, buffers);
        }
    });
}

export function writevSync(fd: number, buffers: ArrayBufferView[], position?: number | null): number {
    validateFd(fd);
    const pos = position === null || position === undefined ? -1 : position;

    // Convert ArrayBufferViews to ArrayBuffers for native call
    const arrayBuffers: ArrayBuffer[] = buffers.map(buf => {
        if (buf instanceof Buffer) {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
        }
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    });

    let written: number;
    try {
        written = NitroFileSystem.writev(fd, arrayBuffers, pos);
    } catch (e) {
        throw ensureFdError(e, 'write');
    }
    if (written < 0) {
        throw makeEbadfError('write');
    }
    return written;
}

export function writev(fd: number, buffers: ArrayBufferView[], callback: WritevCallback): void;
export function writev(fd: number, buffers: ArrayBufferView[], position: number | null, callback: WritevCallback): void;
export function writev(fd: number, buffers: ArrayBufferView[], positionOrCallback: number | null | WritevCallback, callback?: WritevCallback): void {
    let position: number | null;
    let cb: WritevCallback;

    if (typeof positionOrCallback === 'function') {
        position = null;
        cb = positionOrCallback;
    } else {
        position = positionOrCallback;
        cb = callback!;
    }

    setImmediate(() => {
        try {
            const bytesWritten = writevSync(fd, buffers, position);
            cb(null, bytesWritten, buffers);
        } catch (e: any) {
            cb(e);
        }
    });
}

// fdatasync is an alias to fsync (as documented)
export function fdatasyncSync(fd: number): void {
    validateFd(fd);
    try {
        NitroFileSystem.fsync(fd);
    } catch (e: any) {
        const err = ensureFdError(e, 'fdatasync') as NodeJS.ErrnoException;
        if (err.syscall === 'fsync') {
            err.syscall = 'fdatasync';
            err.message = err.message.replace(/, fsync$/, ', fdatasync');
        }
        throw err;
    }
}

export function fdatasync(fd: number, callback: Callback): void {
    validateFd(fd);
    setImmediate(() => {
        try {
            fdatasyncSync(fd);
            callback(null);
        } catch (e: any) {
            callback(e);
        }
    });
}


function validateAppendData(data: unknown): void {
    if (typeof data !== 'string' && !Buffer.isBuffer(data) && !ArrayBuffer.isView(data)) {
        throw makeNodeError('ERR_INVALID_ARG_TYPE', `The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received ${formatReceivedFs(data)}`, TypeError);
    }
}

function validateFsEncoding(options: any): BufferEncoding | undefined {
    const enc = typeof options === 'string' ? options : (options && typeof options === 'object' ? options.encoding : undefined);
    if (enc !== undefined && enc !== null) {
        if (typeof enc !== 'string' || !Buffer.isEncoding(enc)) {
            throw makeNodeError('ERR_INVALID_ARG_VALUE', `The argument '${String(enc)}' is invalid encoding. Received 'encoding'`, TypeError);
        }
        return enc as BufferEncoding;
    }
    return undefined;
}

export function appendFileSync(file: PathLike | number | Buffer, data: string | Buffer, options?: { encoding?: BufferEncoding; mode?: number; flag?: string } | BufferEncoding): void {
    validateAppendData(data);
    const enc = validateFsEncoding(options);
    let mode = 0o666;
    let flag = 'a';

    if (typeof options === 'object' && options !== null) {
        mode = options.mode || mode;
        flag = options.flag || flag;
    }

    const buf = typeof data === 'string' ? Buffer.from(data, enc) : data;

    // Handle file descriptor
    if (typeof file === 'number') {
        writeSync(file, buf);
        return;
    }

    const path = (file instanceof Buffer) ? file.toString() : normalizePath(file);
    const fd = openSync(path, flag, mode);
    try {
        writeSync(fd, buf);
    } finally {
        closeSync(fd);
    }
}


export function appendFile(file: PathLike | number | Buffer, data: string | Buffer, options?: { encoding?: BufferEncoding; mode?: number; flag?: string } | BufferEncoding | Callback, callback?: Callback): void {
    if (typeof options === 'function') {
        callback = options;
        options = undefined;
    }
    validateAppendData(data);
    const enc = validateFsEncoding(options);

    let mode = 0o666;
    let flag = 'a';

    if (typeof options === 'object' && options !== null) {
        mode = options.mode || mode;
        flag = options.flag || flag;
    }

    const buf = typeof data === 'string' ? Buffer.from(data, enc) : data;

    if (typeof file === 'number') {
        write(file, buf, (err: Error | null) => {
            callback?.(err);
        });
        return;
    }

    const path = (file instanceof Buffer) ? file.toString() : normalizePath(file);

    open(path, flag, mode, (err, fd) => {
        if (err) {
            callback?.(err);
            return;
        }
        write(fd!, buf, (err) => {
            close(fd!, (closeErr) => {
                callback?.(err || closeErr);
            });
        });
    });
}




// --- High-level Operations ---

export function readFile(path: PathLike, options?: { encoding?: string; flag?: string } | string | Callback<Buffer | string>, callback?: Callback<Buffer | string>): void {
    if (typeof options === 'function') {
        callback = options;
        options = undefined;
    }

    const normalizedPath = normalizePath(path);
    // Parse options (encoding/flag) if needed
    let encoding: string | undefined;
    if (typeof options === 'string') {
        encoding = options;
    } else if (typeof options === 'object') {
        encoding = options?.encoding;
    }

    setImmediate(() => {
        try {
            const arrayBuffer = NitroFileSystem.readFile(normalizedPath);
            const buffer = Buffer.from(arrayBuffer);
            if (encoding) {
                callback?.(null, buffer.toString(encoding as BufferEncoding));
            } else {
                callback?.(null, buffer);
            }
        } catch (e: any) {
            callback?.(e);
        }
    });
}

export function readFileSync(path: PathLike, options?: { encoding?: string; flag?: string } | string): Buffer | string {
    const normalizedPath = normalizePath(path);
    let encoding: string | undefined;
    if (typeof options === 'string') {
        encoding = options;
    } else if (typeof options === 'object') {
        encoding = options?.encoding;
    }

    const arrayBuffer = NitroFileSystem.readFile(normalizedPath);
    const buffer = Buffer.from(arrayBuffer);

    if (encoding) {
        return buffer.toString(encoding as BufferEncoding);
    }
    return buffer;
}



export function writeFile(path: PathLike, data: string | Buffer | Uint8Array, options?: { encoding?: string; mode?: number; flag?: string } | string | Callback, callback?: Callback): void {
    if (typeof options === 'function') {
        callback = options;
        options = undefined;
    }

    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            const buffer = typeof data === 'string' ? Buffer.from(data, (typeof options === 'string' ? options : (options as any)?.encoding) || 'utf8') :
                (data instanceof Buffer ? data : Buffer.from(data));

            NitroFileSystem.writeFile(normalizedPath, buffer.buffer);
            callback?.(null);
        } catch (e: any) {
            callback?.(e);
        }
    });
}

export function writeFileSync(path: PathLike, data: string | Buffer | Uint8Array, options?: { encoding?: string; mode?: number; flag?: string } | string): void {
    const normalizedPath = normalizePath(path);
    const buffer = typeof data === 'string' ? Buffer.from(data, (typeof options === 'string' ? options : (options as any)?.encoding) || 'utf8') :
        (data instanceof Buffer ? data : Buffer.from(data));

    NitroFileSystem.writeFile(normalizedPath, buffer.buffer);
}

// exports
export * from './Dir';
export * from './ReadStream';
export * from './WriteStream';
export { FSWatcher } from './FSWatcher';
export type { WatchEventType, WatchListener } from './FSWatcher';

import { ReadStream, ReadStreamOptions } from './ReadStream';
import { WriteStream, WriteStreamOptions } from './WriteStream';
import { Dir } from './Dir';
export { ReadStream as FileReadStream, WriteStream as FileWriteStream };

export function createReadStream(path: PathLike | Buffer, options?: string | ReadStreamOptions): ReadStream {
    if (typeof options === 'string') {
        options = { encoding: options as BufferEncoding };
    }
    const p = (path instanceof Buffer) ? path : normalizePath(path);
    return new ReadStream(p, options);
}

export function createWriteStream(path: PathLike | Buffer, options?: string | WriteStreamOptions): WriteStream {
    if (typeof options === 'string') {
        options = { encoding: options as BufferEncoding };
    }
    const p = (path instanceof Buffer) ? path : normalizePath(path);
    return new WriteStream(p, options);
}


export function opendirSync(path: PathLike, options?: any): Dir {
    const normalizedPath = normalizePath(path);
    try {
        const iterator = NitroFileSystem.opendir(normalizedPath);
        return new Dir(iterator, normalizedPath);
    } catch (e: any) {
        if (e && typeof e.message === 'string' && /ENOENT|no such file|not found/i.test(e.message)) {
            const err: any = new Error(`ENOENT: no such file or directory, opendir '${normalizedPath}'`);
            err.errno = e.errno ?? -2;
            err.code = 'ENOENT';
            err.syscall = 'opendir';
            err.path = normalizedPath;
            throw err;
        }
        throw e;
    }
}

export function opendir(path: PathLike, options?: any | ((err: NodeJS.ErrnoException | null, dir: Dir) => void), callback?: (err: NodeJS.ErrnoException | null, dir: Dir) => void): void {
    if (typeof options === 'function') {
        callback = options;
        options = undefined;
    }
    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            const dir = opendirSync(normalizedPath, options);
            callback?.(null, dir);
        } catch (e: any) {
            callback?.(e, null as any);
        }
    });
}

import { FSWatcher, WatchEventType, WatchListener } from './FSWatcher';

/**
 * Watch for changes on a file or directory.
 * Returns an FSWatcher that emits 'change' events.
 */
export function watch(
    filename: PathLike | Buffer,
    options?: { persistent?: boolean; recursive?: boolean; encoding?: BufferEncoding } | WatchListener,
    listener?: WatchListener
): FSWatcher {
    const path = (filename instanceof Buffer) ? filename.toString() : normalizePath(filename);

    if (typeof options === 'function') {
        listener = options;
        options = undefined;
    }

    const watcher = new FSWatcher(path, options as any);

    if (listener) {
        watcher.on('change', listener);
    }

    return watcher;
}

/**
 * Creates a bookmark:// URI (base64 encoded bookmark data) from a physical path.
 */
export function getBookmark(path: PathLike): string {
    return NitroFileSystem.getBookmark(normalizePath(path));
}

/**
 * Resolves a bookmark:// URI back to its original physical path.
 */
export function resolveBookmark(bookmark: string): string {
    return NitroFileSystem.resolveBookmark(bookmark);
}

/**
 * Returns the temporary directory path.
 */
export function getTempPath(): string {
    return NitroFileSystem.getTempPath();
}

// --- Promises API ---
export const promises = {
    constants,
    open: async (path: PathLike, flags: string | number = 'r', mode: number = 0o666): Promise<FileHandle> => {
        return new Promise((resolve, reject) => {
            open(path, flags, mode, (err, fd) => {
                if (err) reject(err);
                else resolve(new FileHandle(fd!));
            });
        });
    },
    read: async (fd: number, buffer: Buffer | Uint8Array, offset: number, length: number, position: number | null): Promise<number> => {
        return new Promise((resolve, reject) => {
            read(fd, buffer, offset, length, position, (err, bytesRead) => {
                if (err) reject(err);
                else resolve(bytesRead!);
            });
        });
    },
    close: async (fd: number): Promise<void> => {
        return new Promise((resolve, reject) => {
            close(fd, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    readFile: async (path: PathLike, options?: { encoding?: string; flag?: string } | string): Promise<string | Buffer> => {
        return new Promise((resolve, reject) => {
            readFile(path, options, (err, data) => {
                if (err) reject(err);
                else resolve(data!);
            });
        });
    },
    getBookmark: async (path: PathLike): Promise<string> => {
        return getBookmark(path);
    },
    resolveBookmark: async (bookmark: string): Promise<string> => {
        return NitroFileSystem.resolveBookmark(bookmark);
    },
    writeFile: async (path: PathLike, data: string | Buffer | Uint8Array, options?: { encoding?: string; mode?: number; flag?: string } | string): Promise<void> => {
        return new Promise((resolve, reject) => {
            writeFile(path, data, options, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    unlink: async (path: PathLike): Promise<void> => {
        return new Promise((resolve, reject) => {
            unlink(path, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    mkdir: async (path: PathLike, mode?: number): Promise<void> => {
        return new Promise((resolve, reject) => {
            mkdir(path, mode, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    rmdir: async (path: PathLike): Promise<void> => {
        return new Promise((resolve, reject) => {
            rmdir(path, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    readdir: async (path: PathLike): Promise<string[]> => {
        return new Promise((resolve, reject) => {
            readdir(path, (err, files) => {
                if (err) reject(err);
                else resolve(files!);
            });
        });
    },
    rename: async (oldPath: PathLike, newPath: PathLike): Promise<void> => {
        return new Promise((resolve, reject) => {
            rename(oldPath, newPath, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    copyFile: async (src: PathLike, dest: PathLike, flags: number = 0): Promise<void> => {
        return new Promise((resolve, reject) => {
            copyFile(src, dest, flags, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    cp: async (src: PathLike, dest: PathLike, options?: CpOptions): Promise<void> => {
        return new Promise((resolve, reject) => {
            cp(src, dest, options as any, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    link: async (existingPath: PathLike, newPath: PathLike): Promise<void> => {
        return new Promise((resolve, reject) => {
            link(existingPath, newPath, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    symlink: async (target: PathLike, path: PathLike, type?: string): Promise<void> => {
        return new Promise((resolve, reject) => {
            symlink(target, path, type, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    readlink: async (path: PathLike, options?: { encoding?: string } | string): Promise<string> => {
        return new Promise((resolve, reject) => {
            readlink(path, options, (err, res) => {
                if (err) reject(err);
                else resolve(res!);
            });
        });
    },
    realpath: async (path: PathLike, options?: { encoding?: string } | string): Promise<string> => {
        return new Promise((resolve, reject) => {
            realpath(path, options, (err, res) => {
                if (err) reject(err);
                else resolve(res!);
            });
        });
    },
    mkdtemp: async (prefix: string, options?: any): Promise<string> => {
        return new Promise((resolve, reject) => {
            mkdtemp(prefix, options, (err, res) => {
                if (err) reject(err);
                else resolve(res!);
            });
        });
    },
    rm: async (path: PathLike, options?: RmOptions): Promise<void> => {
        return new Promise((resolve, reject) => {
            rm(path, options, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    stat: async (path: PathLike): Promise<Stats> => {
        return new Promise((resolve, reject) => {
            stat(path, (err, stats) => {
                if (err) reject(err);
                else resolve(stats as Stats);
            });
        });
    },
    statfs: (async (path: PathLike = Paths.document || '/', options?: StatOptions): Promise<StatFs | BigIntStatFs> => {
        return new Promise((resolve, reject) => {
            statfs(path, options as any, (err: Error | null, stats?: StatFs | BigIntStatFs) => {
                if (err) reject(err);
                else resolve(stats!);
            });
        });
    }) as {
        (path?: PathLike): Promise<StatFs>;
        (path: PathLike, options: { bigint: true }): Promise<BigIntStatFs>;
        (path: PathLike, options?: StatOptions): Promise<StatFs | BigIntStatFs>;
    },
    hashFile: async (path: PathLike, algorithm: HashAlgorithm = 'md5'): Promise<string> => {
        return NitroFileSystem.hashFile(normalizePath(path), algorithm);
    },
    access: async (path: PathLike, mode: number = constants.F_OK): Promise<void> => {
        return new Promise((resolve, reject) => {
            access(path, mode, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    truncate: async (path: PathLike, len: number = 0): Promise<void> => {
        return new Promise((resolve, reject) => {
            truncate(path, len, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    ftruncate: async (fd: number, len: number = 0): Promise<void> => {
        return new Promise((resolve, reject) => {
            ftruncate(fd, len, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    fsync: async (fd: number): Promise<void> => {
        return new Promise((resolve, reject) => {
            fsync(fd, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    chmod: async (path: PathLike, mode: number): Promise<void> => {
        return new Promise((resolve, reject) => {
            chmod(path, mode, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    fchmod: async (fd: number, mode: number): Promise<void> => {
        return new Promise((resolve, reject) => {
            fchmod(fd, mode, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    chown: async (path: PathLike, uid: number, gid: number): Promise<void> => {
        return new Promise((resolve, reject) => {
            chown(path, uid, gid, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    fchown: async (fd: number, uid: number, gid: number): Promise<void> => {
        return new Promise((resolve, reject) => {
            fchown(fd, uid, gid, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    utimes: async (path: PathLike, atime: string | number | Date, mtime: string | number | Date): Promise<void> => {
        return new Promise((resolve, reject) => {
            utimes(path, atime, mtime, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    futimes: async (fd: number, atime: string | number | Date, mtime: string | number | Date): Promise<void> => {
        return new Promise((resolve, reject) => {
            futimes(fd, atime, mtime, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    appendFile: async (file: PathLike | number | Buffer, data: string | Buffer, options?: { encoding?: BufferEncoding; mode?: number; flag?: string } | BufferEncoding): Promise<void> => {
        return new Promise((resolve, reject) => {
            appendFile(file, data, options, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    // Phase 3: Additional Promises API
    lstat: async (path: PathLike): Promise<Stats> => {
        return new Promise((resolve, reject) => {
            lstat(path, (err, stats) => {
                if (err) reject(err);
                else resolve(stats as Stats);
            });
        });
    },
    lchmod: async (path: PathLike, mode: number): Promise<void> => {
        return new Promise((resolve, reject) => {
            lchmod(path, mode, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    lchown: async (path: PathLike, uid: number, gid: number): Promise<void> => {
        return new Promise((resolve, reject) => {
            lchown(path, uid, gid, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    lutimes: async (path: PathLike, atime: string | number | Date, mtime: string | number | Date): Promise<void> => {
        return new Promise((resolve, reject) => {
            lutimes(path, atime, mtime, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    opendir: async (path: PathLike, options?: any): Promise<Dir> => {
        return new Promise((resolve, reject) => {
            opendir(path, options, (err, dir) => {
                if (err) reject(err);
                else resolve(dir);
            });
        });
    },
    glob: async function* (
        patterns: string | readonly string[],
        options?: GlobOptions<boolean>
    ): AsyncGenerator<any, void, undefined> {
        const { list, cwd, withFileTypes, followSymlinks, matcher, isExcluded } = prepareGlobArgs(patterns, options);
        if (list.length === 0) return;

        const seen = new Set<string>();
        const visitedDirs = followSymlinks ? new Set<string>() : null;

        async function* walkAsync(dirPath: string, rel: string, depth: number): AsyncGenerator<any, void, undefined> {
            if (visitedDirs) {
                try {
                    const real = realpathSync(dirPath);
                    if (visitedDirs.has(real)) return;
                    visitedDirs.add(real);
                } catch {
                    return;
                }
            }

            const entries: Dirent[] = [];
            let usedOpendir = false;
            let dir: Dir | null = null;
            try {
                dir = await promises.opendir(dirPath);
                usedOpendir = true;
            } catch (e: any) {
                if (e instanceof TypeError) {
                    // Fallback for minimal mocks where native `opendir` is not implemented
                    try {
                        const list = await new Promise<Dirent[]>((resolve, reject) => {
                            setImmediate(() => {
                                try {
                                    resolve(readdirSync(dirPath, { withFileTypes: true }) as Dirent[]);
                                } catch (err) {
                                    reject(err);
                                }
                            });
                        });
                        entries.push(...list);
                    } catch {
                        return;
                    }
                } else {
                    return;
                }
            }
            if (usedOpendir && dir) {
                try {
                    let ent: Dirent | null;
                    while ((ent = await dir.read()) !== null) {
                        entries.push(ent);
                    }
                } catch {
                    return;
                } finally {
                    try {
                        await dir.close();
                    } catch {
                        // ignore close errors during traversal
                    }
                }
            }

            for (const ent of entries) {
                const relPath = rel ? `${rel}/${ent.name}` : ent.name;
                if (isExcluded(ent, relPath)) continue;

                if (matcher.test(relPath) && !seen.has(relPath)) {
                    seen.add(relPath);
                    yield withFileTypes ? ent : relPath;
                }

                if (depth < matcher.maxDepth) {
                    let isDir = ent.isDirectory();
                    if (!isDir && followSymlinks && ent.isSymbolicLink()) {
                        try {
                            isDir = (statSync(`${dirPath}/${ent.name}`) as Stats).isDirectory();
                        } catch {
                            isDir = false;
                        }
                    }
                    if (isDir) {
                        yield* walkAsync(`${dirPath}/${ent.name}`, relPath, depth + 1);
                    }
                }
            }
        }

        yield* walkAsync(cwd, '', 1);
    },
    watch: async function* (
        filename: PathLike | Buffer,
        options?: { persistent?: boolean; recursive?: boolean; encoding?: BufferEncoding; signal?: AbortSignal }
    ): AsyncGenerator<{ eventType: WatchEventType; filename: Parameters<WatchListener>[1] | null }, void, undefined> {
        const signal = options?.signal;
        if (signal?.aborted) {
            const err = makeNodeError('ABORT_ERR', 'The operation was aborted', Error);
            err.name = 'AbortError';
            throw err;
        }

        const queue: Array<{ eventType: WatchEventType; filename: Parameters<WatchListener>[1] | null }> = [];
        let pendingError: unknown = null;
        let hasError = false;
        let done = false;
        let notify: (() => void) | null = null;

        const wake = () => {
            if (notify) {
                const fn = notify;
                notify = null;
                fn();
            }
        };

        const watcher = watch(filename, options, (eventType, changedFilename) => {
            queue.push({ eventType, filename: changedFilename ?? null });
            wake();
        });

        const onError = (err: unknown) => {
            pendingError = err;
            hasError = true;
            done = true;
            wake();
        };

        const onClose = () => {
            done = true;
            wake();
        };

        const onAbort = () => {
            const err = makeNodeError('ABORT_ERR', 'The operation was aborted', Error);
            err.name = 'AbortError';
            pendingError = err;
            hasError = true;
            done = true;
            watcher.close();
            wake();
        };

        watcher.on('error', onError);
        watcher.on('close', onClose);
        signal?.addEventListener('abort', onAbort, { once: true });

        try {
            while (true) {
                while (queue.length > 0) {
                    yield queue.shift()!;
                }
                if (hasError) {
                    throw pendingError;
                }
                if (done) {
                    return;
                }
                await new Promise<void>((resolve) => {
                    notify = resolve;
                });
            }
        } finally {
            signal?.removeEventListener('abort', onAbort);
            watcher.removeListener('error', onError);
            watcher.removeListener('close', onClose);
            watcher.close();
        }
    },
};


// --- Polling Watcher ---
export class StatWatcher extends EventEmitter {
    listenersList: Array<(curr: Stats, prev: Stats) => void> = [];
    interval: number = 5007;
    timer: any = null;
    prev: Stats | null = null;

    ref(): this {
        if (!this || !(this instanceof StatWatcher)) {
            throw new TypeError("Cannot read properties of null (reading 'Symbol(KFSStatWatcherRefCount)')");
        }
        return this;
    }

    unref(): this {
        if (!this || !(this instanceof StatWatcher)) {
            throw new TypeError("Cannot read properties of null (reading 'Symbol(KFSStatWatcherRefCount)')");
        }
        return this;
    }
}

const statWatchers = new Map<string, StatWatcher>();

export function watchFile(filename: PathLike, options: { interval?: number; persistent?: boolean } | ((curr: Stats, prev: Stats) => void), listener?: (curr: Stats, prev: Stats) => void): StatWatcher {
    validatePathLike(filename);
    const path = normalizePath(filename);
    let interval = 5007;
    let cb: ((curr: Stats, prev: Stats) => void) | undefined;

    if (typeof options === 'function') {
        cb = options;
        listener = undefined;
    } else if (typeof options === 'object' && options !== null) {
        if (options.interval !== undefined) interval = options.interval;
        cb = listener;
    } else {
        cb = listener;
    }

    if (typeof interval !== 'number' || Number.isNaN(interval) || interval < 0 || interval > 4294967295) {
        throw makeNodeError('ERR_OUT_OF_RANGE', `The value of "interval" is out of range. It must be >= 0 && <= 4294967295. Received ${interval}`, RangeError);
    }
    if (typeof cb !== 'function') {
        throw makeNodeError('ERR_INVALID_ARG_TYPE', `The "listener" argument must be of type function. Received ${formatReceivedFs(cb)}`, TypeError);
    }

    let watcher = statWatchers.get(path);
    if (!cb) {
        return watcher ?? new StatWatcher();
    }

    if (watcher) {
        watcher.listenersList.push(cb);
        watcher.on('change', cb);
        return watcher;
    } else {
        // Start watching
        let prevStats: Stats;
        try {
            prevStats = statSync(path) as Stats;  // Always use regular Stats for watchFile
        } catch {
            prevStats = new Stats({ dev: 0, ino: 0, mode: 0, nlink: 0, uid: 0, gid: 0, rdev: 0, size: 0, blksize: 0, blocks: 0, atimeMs: 0, mtimeMs: 0, ctimeMs: 0, birthtimeMs: 0 } as any);
        }

        const newWatcher = new StatWatcher();
        newWatcher.listenersList = [cb];
        newWatcher.interval = interval;
        newWatcher.prev = prevStats;
        newWatcher.on('change', cb);

        const timer = setInterval(() => {
            stat(path, (err, curr) => {
                if (err) {
                    const empty = new Stats({ dev: 0, ino: 0, mode: 0, nlink: 0, uid: 0, gid: 0, rdev: 0, size: 0, blksize: 0, blocks: 0, atimeMs: 0, mtimeMs: 0, ctimeMs: 0, birthtimeMs: 0 } as any);
                    if (newWatcher.prev && newWatcher.prev.mtimeMs !== 0) {
                        newWatcher.listenersList.forEach(l => l(empty, newWatcher.prev!));
                        newWatcher.prev = empty;
                    }
                    return;
                }

                if (curr) {
                    const currStats = curr as Stats;
                    if (newWatcher.prev && newWatcher.prev.mtimeMs !== currStats.mtimeMs) {
                        newWatcher.listenersList.forEach(l => l(currStats, newWatcher.prev!));
                        newWatcher.prev = currStats;
                    } else if (newWatcher.prev === null) {
                        newWatcher.prev = currStats;
                    } else if (newWatcher.prev.mtimeMs === 0 && currStats.mtimeMs !== 0) {
                        newWatcher.listenersList.forEach(l => l(currStats, newWatcher.prev!));
                        newWatcher.prev = currStats;
                    }
                }
            });
        }, interval);

        newWatcher.timer = timer;
        statWatchers.set(path, newWatcher);
        return newWatcher;
    }
}

export function unwatchFile(filename: PathLike, listener?: (curr: Stats, prev: Stats) => void): void {
    validatePathLike(filename);
    const path = normalizePath(filename);
    const watcher = statWatchers.get(path);
    if (!watcher) return;

    if (listener) {
        watcher.listenersList = watcher.listenersList.filter(l => l !== listener);
        watcher.removeListener('change', listener);
    } else {
        watcher.listenersList = [];
        watcher.removeAllListeners('change');
    }

    if (watcher.listenersList.length === 0) {
        clearInterval(watcher.timer);
        watcher.emit('stop');
        statWatchers.delete(path);
    }
}

export function existsSync(path: PathLike): boolean {
    try {
        accessSync(path, constants.F_OK);
        return true;
    } catch {
        return false;
    }
}

export function exists(path: PathLike, callback: (exists: boolean) => void): void {
    try {
        access(path, constants.F_OK, (err) => {
            callback(!err);
        });
    } catch {
        setImmediate(() => callback(false));
    }
}
(exists as any)[Symbol.for('nodejs.util.promisify.custom')] = function exists(path: PathLike): Promise<boolean> {
    return new Promise((resolve) => {
        try {
            access(path, constants.F_OK, (err) => {
                resolve(!err);
            });
        } catch {
            resolve(false);
        }
    });
};

export function readdirSync(path: PathLike, options?: { encoding?: BufferEncoding | null; withFileTypes?: boolean } | BufferEncoding | null): string[] | Dirent[] {
    const normalizedPath = normalizePath(path);
    const files = NitroFileSystem.readdir(normalizedPath);
    let withFileTypes = false;

    if (typeof options === 'object' && options !== null) {
        withFileTypes = options.withFileTypes === true;
    }

    if (!withFileTypes) {
        return files;
    }

    // Map to Dirent
    return files.map(file => {
        try {
            const s = lstatSync(`${normalizedPath}/${file}`); // Using lstat to properly identify symlinks
            // s.mode may be number or bigint depending on Stats/BigIntStats
            return new Dirent(file, Number(s.mode), normalizedPath);
        } catch {
            // Race condition: file deleted? Return unknown or skip? Node includes it? 
            // We return dummy? Or file generic?
            return new Dirent(file, 0, normalizedPath);
        }
    });
}

export function readdir(path: PathLike, options?: { encoding?: BufferEncoding | null; withFileTypes?: boolean } | BufferEncoding | null | ReaddirCallback, callback?: ReaddirCallback): void {
    let cb: ReaddirCallback;
    let withFileTypes = false;

    if (typeof options === 'function') {
        cb = options;
        options = undefined;
    } else {
        cb = callback!;
        if (typeof options === 'object' && options !== null) {
            withFileTypes = options.withFileTypes === true;
        }
    }

    const normalizedPath = normalizePath(path);
    setImmediate(() => {
        try {
            const res = readdirSync(normalizedPath, { withFileTypes });
            cb(null, res as any);
        } catch (e: any) {
            cb(e);
        }
    });
}


// Export default object
bindFileHandleOps({
    closeSync,
    readSync,
    readvSync,
    writeSync,
    writevSync,
    fstatSync,
    fchmodSync,
    fchownSync,
    fdatasyncSync,
    fsyncSync,
    ftruncateSync,
    futimesSync,
    appendFileSync,
    createReadStream,
    createWriteStream,
});

export async function openAsBlob(path: PathLike, options?: { type?: string }): Promise<any> {
    validatePathLike(path);
    const BlobCtor = (globalThis as any).Blob;
    if (typeof BlobCtor !== 'function') {
        throw new Error('Blob is not available');
    }
    try {
        const data = await promises.readFile(path);
        return new BlobCtor([data], { type: options?.type ?? '' });
    } catch {
        throw makeNodeError('ERR_INVALID_ARG_VALUE', 'Unable to open file as blob', TypeError);
    }
}

function prepareGlobArgs(
    patterns: string | readonly string[],
    options?: GlobOptions<boolean>
) {
    if (typeof patterns !== 'string' && !Array.isArray(patterns)) {
        throw makeNodeError(
            'ERR_INVALID_ARG_TYPE',
            `The "patterns" argument must be of type string or an instance of Array. Received ${formatReceivedFs(patterns)}`,
            TypeError
        );
    }
    const list: string[] = Array.isArray(patterns) ? [...patterns] : [patterns];
    for (const p of list) {
        if (typeof p !== 'string') {
            throw makeNodeError(
                'ERR_INVALID_ARG_TYPE',
                `The "patterns" argument must be of type string. Received ${formatReceivedFs(p)}`,
                TypeError
            );
        }
    }

    if (options !== undefined && (options === null || typeof options !== 'object')) {
        throw makeNodeError(
            'ERR_INVALID_ARG_TYPE',
            `The "options" argument must be of type object. Received ${formatReceivedFs(options)}`,
            TypeError
        );
    }

    const withFileTypes = Boolean(options?.withFileTypes);
    const followSymlinks = Boolean(options?.followSymlinks);
    const cwd = options?.cwd ? normalizePath(options.cwd) : '.';

    let isExcluded: (ent: Dirent, relPath: string) => boolean = () => false;
    const exclude = options?.exclude;
    if (exclude !== undefined) {
        if (typeof exclude === 'function') {
            isExcluded = withFileTypes
                ? (ent) => Boolean((exclude as (entry: Dirent) => boolean)(ent))
                : (_ent, relPath) => Boolean((exclude as (entry: string) => boolean)(relPath));
        } else if (Array.isArray(exclude)) {
            for (const p of exclude) {
                if (typeof p !== 'string') {
                    throw makeNodeError(
                        'ERR_INVALID_ARG_TYPE',
                        `The "options.exclude" items must be of type string. Received ${formatReceivedFs(p)}`,
                        TypeError
                    );
                }
            }
            if (exclude.length > 0) {
                const excludeMatcher = compileGlobMatcher(exclude);
                isExcluded = (_ent, relPath) => excludeMatcher.test(relPath);
            }
        } else {
            throw makeNodeError(
                'ERR_INVALID_ARG_TYPE',
                `The "options.exclude" property must be of type function or an instance of Array. Received ${formatReceivedFs(exclude)}`,
                TypeError
            );
        }
    }

    const matcher = compileGlobMatcher(list);
    return { list, cwd, withFileTypes, followSymlinks, matcher, isExcluded };
}

export function globSync(patterns: string | readonly string[], options: GlobOptions<true>): Dirent[];
export function globSync(patterns: string | readonly string[], options?: GlobOptions<false>): string[];
export function globSync(patterns: string | readonly string[], options?: GlobOptions<boolean>): string[] | Dirent[];
export function globSync(patterns: string | readonly string[], options?: GlobOptions<boolean>): any[] {
    const { list, cwd, withFileTypes, followSymlinks, matcher, isExcluded } = prepareGlobArgs(patterns, options);
    if (list.length === 0) return [];

    const results: any[] = [];
    const seen = new Set<string>();
    const visitedDirs = followSymlinks ? new Set<string>() : null;

    function walk(dir: string, rel: string, depth: number) {
        if (visitedDirs) {
            try {
                const real = realpathSync(dir);
                if (visitedDirs.has(real)) return;
                visitedDirs.add(real);
            } catch {
                return;
            }
        }

        let entries: Dirent[];
        try {
            entries = readdirSync(dir, { withFileTypes: true }) as Dirent[];
        } catch {
            return;
        }
        for (const ent of entries) {
            const relPath = rel ? `${rel}/${ent.name}` : ent.name;
            if (isExcluded(ent, relPath)) continue;

            if (matcher.test(relPath) && !seen.has(relPath)) {
                seen.add(relPath);
                results.push(withFileTypes ? ent : relPath);
            }

            if (depth < matcher.maxDepth) {
                let isDir = ent.isDirectory();
                if (!isDir && followSymlinks && ent.isSymbolicLink()) {
                    try {
                        isDir = (statSync(`${dir}/${ent.name}`) as Stats).isDirectory();
                    } catch {
                        isDir = false;
                    }
                }
                if (isDir) {
                    walk(`${dir}/${ent.name}`, relPath, depth + 1);
                }
            }
        }
    }

    walk(cwd, '', 1);
    return results;
}

export function glob(patterns: string | readonly string[], callback: Callback<string[]>): void;
export function glob(patterns: string | readonly string[], options: GlobOptions<true>, callback: Callback<Dirent[]>): void;
export function glob(patterns: string | readonly string[], options: GlobOptions<false>, callback: Callback<string[]>): void;
export function glob(patterns: string | readonly string[], optionsOrCb: any, callback?: any): void {
    let options = optionsOrCb;
    let cb = callback;
    if (typeof optionsOrCb === 'function') {
        cb = optionsOrCb;
        options = undefined;
    }
    try {
        const res = globSync(patterns, options);
        setImmediate(() => cb?.(null, res));
    } catch (e: any) {
        setImmediate(() => cb?.(e));
    }
}

export { FileHandle };

export default {
    // Constants
    constants,
    // Methods
    access,
    accessSync,
    appendFile,
    appendFileSync,
    chmod,
    chmodSync,
    chown,
    chownSync,
    close,
    closeSync,
    copyFile,
    copyFileSync,
    cp,
    cpSync,
    exists,
    existsSync,
    fchmod,
    fchmodSync,
    fchown,
    fchownSync,
    fstat,
    fstatSync,
    fsync,
    fsyncSync,
    ftruncate,
    ftruncateSync,
    futimes,
    futimesSync,
    lchmod,
    lchmodSync,
    lchown,
    lchownSync,
    link,
    linkSync,
    lstat,
    lstatSync,
    lutimes,
    lutimesSync,
    mkdir,
    mkdirSync,
    mkdtemp,
    mkdtempSync,
    createReadStream,
    createWriteStream,
    open,
    openSync,
    opendir,
    opendirSync,
    read,
    readFile,
    readFileSync,
    readlink,
    readlinkSync,
    readSync,
    readdir,
    readdirSync,
    realpath,
    realpathSync,
    rename,
    renameSync,
    rm,
    rmSync,
    rmdir,
    rmdirSync,
    stat,
    statSync,
    statfs,
    statfsSync,
    hashFileSync,
    symlink,
    symlinkSync,
    truncate,
    truncateSync,
    unlink,
    unlinkSync,
    utimes,
    utimesSync,
    watch,
    watchFile,
    unwatchFile,
    write,
    writeFile,
    writeFileSync,
    writeSync,
    // Vector I/O
    readv,
    readvSync,
    writev,
    writevSync,
    // fdatasync (alias to fsync)
    fdatasync,
    fdatasyncSync,
    // Classes
    Stats,
    BigIntStats,
    StatFs,
    StatWatcher,
    Dirent,
    Dir,
    FileHandle,
    FSWatcher,
    ReadStream,
    WriteStream,
    FileReadStream: ReadStream,
    FileWriteStream: WriteStream,
    openAsBlob,
    glob,
    globSync,
    // Promisified
    promises,
    getBookmark,
    resolveBookmark,
    getTempPath,
    pickFiles,
    pickDirectory,
    // Path constants & URI helpers
    Paths,
    FileProtectionKeys,
    bundleUri,
    toFileUri,
    toPlatformAssetUri,
    getBundleAssetUri,
    normalizePath,
    getFlags,
};
