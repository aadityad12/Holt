export class TrackerError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "TrackerError";
    this.code = code;
    this.details = details;
  }
}

export function openTracker(dir, options = {}) {
  void dir;
  void options;
  throw new Error("Not implemented");
}
