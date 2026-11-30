/**
 * The most bytes a Unix socket path may have on a platform. sun_path is 108
 * bytes on Linux and 104 on macOS and the BSDs, and one of them is the NUL.
 * An unknown platform gets the smaller figure, so a path accepted anywhere is
 * accepted everywhere.
 */
export function maxSocketPathBytes(platform: NodeJS.Platform): number {
  return platform === "linux" ? 107 : 103;
}

/** The limit for the platform this process runs on. */
export const MAX_SOCKET_PATH_BYTES: number = maxSocketPathBytes(process.platform);
