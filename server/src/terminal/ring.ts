/** A byte-oriented history. Sequence numbers count all bytes ever appended. */
export class TerminalRing {
  private readonly storage: Buffer;
  private start = 0;
  private length = 0;
  seq = 0;
  wrapped = false;

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1)
      throw new RangeError("invalid ring capacity");
    this.storage = Buffer.allocUnsafe(capacity);
  }

  append(bytes: Uint8Array): void {
    const capacity = this.storage.length;
    this.seq += bytes.length;
    if (this.length + bytes.length > capacity) this.wrapped = true;
    if (bytes.length >= capacity) {
      this.storage.set(bytes.subarray(bytes.length - capacity));
      this.start = 0;
      this.length = capacity;
      return;
    }
    const overflow = Math.max(0, this.length + bytes.length - capacity);
    this.start = (this.start + overflow) % capacity;
    this.length -= overflow;
    const end = (this.start + this.length) % capacity;
    const first = Math.min(bytes.length, capacity - end);
    this.storage.set(bytes.subarray(0, first), end);
    this.storage.set(bytes.subarray(first), 0);
    this.length += bytes.length;
  }

  get size(): number {
    return this.length;
  }

  /** Contiguous views over the buffered history, avoiding a full-buffer copy on replay. */
  slices(): readonly Buffer[] {
    if (this.length === 0) return [];
    const first = Math.min(this.length, this.storage.length - this.start);
    const tail = this.length - first;
    if (tail === 0) {
      return [this.storage.subarray(this.start, this.start + first)];
    }
    return [this.storage.subarray(this.start, this.start + first), this.storage.subarray(0, tail)];
  }

  snapshot(): Buffer {
    return Buffer.concat(this.slices());
  }
}
