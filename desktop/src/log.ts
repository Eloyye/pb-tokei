import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

export const DEFAULT_LOG_FILE_NAME = "backend.log";
export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_LOG_MAX_FILES = 3;
export const DEFAULT_STDERR_TAIL_LINES = 20;

const MAX_PENDING_LINE_CHARS = 64 * 1024;

export interface LogSink {
  readonly filePath: string;
  writeStdout(chunk: Buffer | string): void;
  writeStderr(chunk: Buffer | string): void;
  stderrTail(): readonly string[];
  close(): void;
}

export interface RotatingLogOptions {
  readonly logsDir: string;
  readonly fileName?: string;
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly tailLines?: number;
}

export class StderrTailBuffer {
  private readonly maxLines: number;
  private readonly decoder = new StringDecoder("utf8");
  private readonly lines: string[] = [];
  private pending = "";

  constructor(maxLines: number = DEFAULT_STDERR_TAIL_LINES) {
    this.maxLines = Math.max(0, Math.floor(maxLines));
  }

  push(chunk: Buffer | string): void {
    if (this.maxLines === 0) {
      return;
    }
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    if (text.length === 0) {
      return;
    }

    const combined = this.pending + text;
    const parts = combined.split(/\r\n|\n|\r/);
    const trailing = parts.pop() ?? "";

    for (const part of parts) {
      this.appendLine(part);
    }

    this.pending =
      trailing.length > MAX_PENDING_LINE_CHARS ? trailing.slice(-MAX_PENDING_LINE_CHARS) : trailing;
  }

  tail(): readonly string[] {
    if (this.maxLines === 0) {
      return [];
    }
    const trimmedPending = this.pending.trim();
    if (trimmedPending.length === 0) {
      return [...this.lines];
    }
    if (this.lines.length < this.maxLines) {
      return [...this.lines, trimmedPending];
    }
    return [...this.lines.slice(1), trimmedPending];
  }

  private appendLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return;
    }
    this.lines.push(trimmed);
    if (this.lines.length > this.maxLines) {
      this.lines.shift();
    }
  }
}

export class RotatingLog implements LogSink {
  readonly filePath: string;
  private readonly logsDir: string;
  private readonly fileStem: string;
  private readonly fileExt: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly stderrBuffer: StderrTailBuffer;
  private fd: number | null = null;
  private currentBytes = 0;
  private closed = false;

  constructor(options: RotatingLogOptions) {
    const fileName = options.fileName ?? DEFAULT_LOG_FILE_NAME;
    const parsedName = path.parse(fileName);

    this.logsDir = options.logsDir;
    this.fileStem = parsedName.name;
    this.fileExt = parsedName.ext;
    this.filePath = path.join(this.logsDir, fileName);
    this.maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_LOG_MAX_BYTES));
    this.maxFiles = Math.max(0, Math.floor(options.maxFiles ?? DEFAULT_LOG_MAX_FILES));
    this.stderrBuffer = new StderrTailBuffer(options.tailLines ?? DEFAULT_STDERR_TAIL_LINES);

    fs.mkdirSync(this.logsDir, { recursive: true });
    this.openAppend();
  }

  writeStdout(chunk: Buffer | string): void {
    this.writeChunk(chunk);
  }

  writeStderr(chunk: Buffer | string): void {
    this.stderrBuffer.push(chunk);
    this.writeChunk(chunk);
  }

  stderrTail(): readonly string[] {
    return this.stderrBuffer.tail();
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } finally {
        this.fd = null;
      }
    }
  }

  private backupPath(index: number): string {
    return path.join(this.logsDir, `${this.fileStem}.${index}${this.fileExt}`);
  }

  private openAppend(): void {
    try {
      this.currentBytes = fs.statSync(this.filePath).size;
    } catch {
      this.currentBytes = 0;
    }
    this.fd = fs.openSync(this.filePath, "a");
  }

  private writeChunk(chunk: Buffer | string): void {
    if (this.closed || this.fd === null) {
      return;
    }
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (buffer.byteLength === 0) {
      return;
    }

    try {
      if (this.currentBytes > 0 && this.currentBytes + buffer.byteLength > this.maxBytes) {
        this.rotate();
      }

      if (this.fd === null) {
        return;
      }

      let offset = 0;
      while (offset < buffer.byteLength) {
        const written = fs.writeSync(this.fd, buffer, offset, buffer.byteLength - offset);
        if (written <= 0) {
          break;
        }
        offset += written;
      }
      this.currentBytes += offset;
    } catch {
      this.close();
    }
  }

  private rotate(): void {
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
    }

    if (this.maxFiles === 0) {
      fs.rmSync(this.filePath, { force: true });
    } else {
      fs.rmSync(this.backupPath(this.maxFiles), { force: true });

      for (let index = this.maxFiles - 1; index >= 1; index -= 1) {
        const source = this.backupPath(index);
        const destination = this.backupPath(index + 1);
        if (fs.existsSync(source)) {
          fs.renameSync(source, destination);
        }
      }

      if (fs.existsSync(this.filePath)) {
        fs.renameSync(this.filePath, this.backupPath(1));
      }
    }

    this.currentBytes = 0;
    this.fd = fs.openSync(this.filePath, "a");
  }
}
