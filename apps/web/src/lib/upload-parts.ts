const MEBIBYTE = 1024 ** 2;
const MAXIMUM_PARTS = 10_000;

export function calculatePartSize(sizeBytes: number) {
  return (
    Math.max(10, Math.ceil(sizeBytes / MAXIMUM_PARTS / MEBIBYTE)) * MEBIBYTE
  );
}

export function expectedParts(sizeBytes: number) {
  return Math.ceil(sizeBytes / calculatePartSize(sizeBytes));
}

export function completePartList(
  sizeBytes: number,
  sortedParts: { partNumber: number }[],
) {
  return (
    sortedParts.length === expectedParts(sizeBytes) &&
    sortedParts.every(({ partNumber }, index) => partNumber === index + 1)
  );
}
