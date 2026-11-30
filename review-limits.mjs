const MiB = 1024 * 1024;

export const FILE_BYTES = 100 * MiB;
export const MAX_FILES = 5;
// Allow 1 MiB beyond the five payloads for multipart headers and metadata.
export const REQUEST_BYTES = MAX_FILES * FILE_BYTES + MiB;
