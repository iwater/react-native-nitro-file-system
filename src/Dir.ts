import { HybridDirIterator } from './specs/HybridDirIterator.nitro';
import { NitroFileSystem } from './native';
import { Dirent } from './shared';

export { Dirent };

interface DirState {
    internal: HybridDirIterator;
    path: string;
    closed: boolean;
}

const dirStates = new WeakMap<Dir, DirState>();

function createDirClosedError(): Error {
    const err = new Error('Directory handle was closed') as NodeJS.ErrnoException;
    err.code = 'ERR_DIR_CLOSED';
    return err;
}

export class Dir {
    constructor(handle: HybridDirIterator, path: string, _options?: any) {
        if (arguments.length === 0 || handle === undefined) {
            const err = new TypeError('The "handle" argument must be specified') as TypeError & { code: string };
            err.code = 'ERR_MISSING_ARGS';
            throw err;
        }
        dirStates.set(this, { internal: handle, path, closed: false });
    }

    get path(): string {
        const state = dirStates.get(this);
        if (!state) {
            throw new TypeError("Cannot read private member #path from an object whose class did not declare it");
        }
        return state.path;
    }

    close(cb?: (err?: NodeJS.ErrnoException) => void): Promise<void> | undefined {
        const state = dirStates.get(this);
        if (!state) {
            throw new TypeError("Cannot read private member #closed from an object whose class did not declare it");
        }
        if (typeof cb === 'function') {
            try {
                this.closeSync();
                setImmediate(() => cb(undefined));
            } catch (e: any) {
                setImmediate(() => cb(e));
            }
            return undefined;
        }
        return new Promise((resolve, reject) => {
            try {
                this.closeSync();
                resolve();
            } catch (e: any) {
                reject(e);
            }
        });
    }

    closeSync(): void {
        const state = dirStates.get(this);
        if (!state) {
            throw new TypeError("Cannot read private member #closed from an object whose class did not declare it");
        }
        if (state.closed) {
            throw createDirClosedError();
        }
        state.closed = true;
        state.internal.close();
    }

    processReadResult(result: string[] | null, _callback?: any): Dirent | null {
        if (!result || result.length === 0) return null;
        const name = result[0];
        const dirPath = dirStates.get(this)?.path ?? '';
        let mode = 0;
        try {
            const sep = dirPath.endsWith('/') ? '' : '/';
            const st = NitroFileSystem.lstat(`${dirPath}${sep}${name}`);
            mode = st.mode;
        } catch {}
        return new Dirent(name, mode, dirPath);
    }

    read(): Promise<Dirent | null>;
    read(cb: (err: NodeJS.ErrnoException | null, dirEnt: Dirent | null) => void): void;
    read(cb?: (err: NodeJS.ErrnoException | null, dirEnt: Dirent | null) => void): Promise<Dirent | null> | undefined {
        const state = dirStates.get(this);
        if (!state) {
            throw new TypeError("Cannot read private member #closed from an object whose class did not declare it");
        }
        if (state.closed) {
            throw createDirClosedError();
        }
        if (typeof cb === 'function') {
            try {
                const result = this.readSync();
                setImmediate(() => cb(null, result));
            } catch (e: any) {
                setImmediate(() => cb(e, null));
            }
            return undefined;
        }
        return new Promise((resolve, reject) => {
            try {
                const result = this.readSync();
                resolve(result);
            } catch (e: any) {
                reject(e);
            }
        });
    }

    readSync(): Dirent | null {
        const state = dirStates.get(this);
        if (!state) {
            throw new TypeError("Cannot read private member #closed from an object whose class did not declare it");
        }
        if (state.closed) {
            throw createDirClosedError();
        }
        const name = state.internal.next();
        if (name == null) return null;
        let mode = 0;
        try {
            const sep = state.path.endsWith('/') ? '' : '/';
            const fullPath = `${state.path}${sep}${name}`;
            const st = NitroFileSystem.lstat(fullPath);
            mode = st.mode;
        } catch {
            // Entry may have been removed between readdir and lstat
        }
        return new Dirent(name, mode, state.path);
    }

    readSyncRecursive(_result?: any): Dirent | null {
        return this.readSync();
    }

    async *entries(): AsyncIterableIterator<Dirent> {
        let entry: Dirent | null;
        while ((entry = await this.read()) !== null) {
            yield entry;
        }
    }

    async *[Symbol.asyncIterator](): AsyncIterableIterator<Dirent> {
        try {
            let entry: Dirent | null;
            while ((entry = await this.read()) !== null) {
                yield entry;
            }
        } finally {
            const state = dirStates.get(this);
            if (state && !state.closed) {
                await this.close();
            }
        }
    }
}
