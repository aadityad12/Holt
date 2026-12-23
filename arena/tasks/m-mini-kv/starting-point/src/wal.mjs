export class CorruptionError extends Error {
  constructor(message) {
    super(message);
    this.name = "CorruptionError";
  }
}

export function computeRecordHash(record) {
  void record;
  throw new Error("Not implemented");
}

export function formatWalLine(record) {
  void record;
  throw new Error("Not implemented");
}

export function readWal(walPath) {
  void walPath;
  throw new Error("Not implemented");
}
