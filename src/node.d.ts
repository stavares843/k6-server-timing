// The Node APIs the CLI uses, declared here so @types/node is not needed.
interface NodeErrorLike extends Error {
  code?: string;
  path?: string;
}

interface Writable {
  write(chunk: string): unknown;
}

interface Readable extends AsyncIterable<unknown> {
  on(event: 'error', listener: (error: Error) => void): this;
  pipe<T extends Readable>(destination: T): T;
  destroy(error?: Error): this;
}

declare const process: {
  argv: string[];
  exitCode: number | undefined;
  stdout: Writable;
  stderr: Writable;
};

declare const Buffer: {
  alloc(size: number): Uint8Array;
};

declare module 'node:fs' {
  export function createReadStream(path: string): Readable;
}

declare module 'node:fs/promises' {
  interface FileHandle {
    read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
    close(): Promise<void>;
  }
  export function open(path: string, flags: string): Promise<FileHandle>;
  export function readFile(path: string, encoding: 'utf8'): Promise<string>;
  export function writeFile(path: string, data: string): Promise<void>;
}

declare module 'node:path' {
  export function basename(path: string): string;
}

declare module 'node:readline' {
  export function createInterface(options: { input: Readable; crlfDelay: number }): AsyncIterable<string>;
}

declare module 'node:zlib' {
  export function createGunzip(): Readable;
}

declare module 'node:util' {
  interface OptionConfig {
    type: 'string' | 'boolean';
    multiple?: boolean;
    short?: string;
  }
  export function parseArgs(config: {
    args: string[];
    allowPositionals: boolean;
    options: Record<string, OptionConfig>;
  }): { values: Record<string, string | boolean | string[] | undefined>; positionals: string[] };
}
