import { StringDecoder } from "node:string_decoder";

const DEFAULT_MAX_FRAME_BYTES = 4 * 1024 * 1024;

/**
 * newline-delimited JSON 的行切分器。
 *
 * 使用 StringDecoder 处理跨 chunk 的多字节字符，内部缓冲不完整的半包，
 * 并兼容 CRLF。只返回非空行，调用方无需再次清洗。
 */
export class LineSplitter {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";

  constructor(private readonly maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES) {}

  /**
   * 追加一段字节流，返回其中已完整的行。
   *
   * Args:
   *   chunk: 子进程 stdout 的可读流分片。
   *
   * Returns:
   *   string[]: 本次可解析的完整行（不含换行符）。
   *
   * Raises:
   *   Error: 未闭合的单帧超过上限，视为协议破坏。
   */
  push(chunk: Buffer): string[] {
    this.buffer += this.decoder.write(chunk);
    const lines: string[] = [];

    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const rawLine = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);

      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.trim() !== "") {
        lines.push(line);
      }

      newlineIndex = this.buffer.indexOf("\n");
    }

    if (Buffer.byteLength(this.buffer, "utf8") > this.maxFrameBytes) {
      throw new Error(`协议帧超过上限 ${this.maxFrameBytes} 字节`);
    }

    return lines;
  }
}
