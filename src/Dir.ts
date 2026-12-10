import { HybridDirIterator } from './specs/HybridDirIterator.nitro';
import { NitroFileSystem } from './native';
import { Dirent } from './shared';

export { Dirent };

interface DirState {
    internal: HybridDirIterator;
    closed: boolean;
}

const dirStates = new WeakMap<Dir, DirState>();

function createDirClosedError(): Error {
    const err = new Error('Directory handle was closed') as NodeJS.ErrnoException;
    err.code = 'ERR_DIR_CLOSED';
    return err;
}

export class Dir {
    path: string;

    constructor(handle: HybridDirIterator, path: string, _options?: any) {
        this.path = path;
        dirStates.set(this, { internal: handle, closed: false });
    }

    close(cb?: (err?: NodeJS.ErrnoException) => void): Promise<void> {
        return new Promise((resolve, reject) => {
            try {
                this.closeSync();
                cb?.(undefined);
                resolve();
            } catch (e: any) {
                cb?.(e);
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

    read(cb?: (err: NodeJS.ErrnoException | null, dirEnt: Dirent | null) => void): Promise<Dirent | null> {
        return new Promise((resolve, reject) => {
            try {
                const result = this.readSync();
                cb?.(null, result);
                resolve(result);
            } catch (e: any) {
                cb?.(e, null);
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
            const sep = this.path.endsWith('/') ? '' : '/';
            const fullPath = `${this.path}${sep}${name}`;
            const st = NitroFileSystem.lstat(fullPath);
            mode = st.mode;
        } catch {
            // Entry may have been removed between readdir and lstat
        }
        return new Dirent(name, mode, this.path);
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
