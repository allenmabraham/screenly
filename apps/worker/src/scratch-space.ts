import { statfs } from "node:fs/promises";

const MINIMUM_HEADROOM_BYTES = 64 * 1024 * 1024;

export class InsufficientScratchSpaceError extends Error {
  constructor(
    readonly requiredBytes: number,
    readonly availableBytes: number,
    directory: string,
  ) {
    super(
      `Insufficient scratch space in ${directory}: the recording needs at least ` +
        `${formatBytes(requiredBytes)} but only ${formatBytes(availableBytes)} is free. ` +
        "Raise the processor's memory or disk limit, or point PROCESSING_TEMP_DIR at a mounted volume.",
    );
    this.name = "InsufficientScratchSpaceError";
  }
}

// Check each new file against *current* free space. Existing source/playback
// files are already charged by statfs. Reserve headroom for muxing and previews.
export function requiredScratchBytes(nextFileBytes: number) {
  return Math.ceil(nextFileBytes + Math.max(MINIMUM_HEADROOM_BYTES, nextFileBytes * 0.25));
}

export function hasSufficientScratchSpace(
  availableBytes: number,
  nextFileBytes: number,
) {
  return availableBytes >= requiredScratchBytes(nextFileBytes);
}

export async function assertScratchSpace(
  directory: string,
  nextFileBytes: number,
) {
  let availableBytes: number;
  try {
    const stats = await statfs(directory);
    availableBytes = Number(stats.bavail) * Number(stats.bsize);
  } catch {
    // Unknown filesystems (or platforms without statfs) fall through to the
    // existing behaviour rather than blocking processing on a probe failure.
    return Number.POSITIVE_INFINITY;
  }

  if (!hasSufficientScratchSpace(availableBytes, nextFileBytes)) {
    throw new InsufficientScratchSpaceError(
      requiredScratchBytes(nextFileBytes),
      availableBytes,
      directory,
    );
  }
  return availableBytes - MINIMUM_HEADROOM_BYTES;
}

function formatBytes(bytes: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}
