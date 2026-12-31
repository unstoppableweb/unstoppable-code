#ifndef CANOPY_CONFINED_READ_WIN_H
#define CANOPY_CONFINED_READ_WIN_H

#include <node_api.h>

// readConfinedFile(root, components, maxBytes): one W5 capture file read
// through handles opened from the trusted root (CAN-5202).
napi_value confined_read_file(napi_env env, napi_callback_info info);

// readConfinedFileAsync(root, components, maxBytes): the same read on a libuv
// pool thread; resolves with readConfinedFile's result (CAN-9905).
napi_value confined_read_file_async(napi_env env, napi_callback_info info);

// readConfinedWindowAsync(root, components, maxBytes, mode): archive reads
// with strict whole-file (0), prefix (1) or suffix (2) bounds.
napi_value confined_read_window_async(napi_env env, napi_callback_info info);

// listConfinedDirectory(root, components, limit): the entries (name, kind,
// size) of a directory reached as readConfinedFile reaches a file, at most
// `limit` of them, on a libuv pool thread (CAN-9905). No components lists the
// root itself.
napi_value confined_list_directory(napi_env env, napi_callback_info info);

// transcriptRootIdentityAsync(root, [], 0): the Claude worker transcript
// root's identity stamp, volume, file index and creation time (CAN-9909).
napi_value transcript_root_identity_async(napi_env env,
                                          napi_callback_info info);

// readTranscriptWindowAsync(root, components, maxBytes, stamp): a whole-file
// windowed read below a root whose handle still matches `stamp` (CAN-9909).
napi_value read_transcript_window_async(napi_env env, napi_callback_info info);

// folderEntryCommit("unlink", root, components, parentIdentity, entryIdentity)
// folderEntryCommit("rename", root, fromComponents, fromParent, fromEntry,
//                   toComponents, toParent, toEntry):
// removes or atomically replaces a single-link regular file relative to opened
// ancestor handles from `root`, after verifying parent and entry
// `<volumeSerial>:<fileIndex>` identities and final paths (CAN-9905).
napi_value confined_folder_entry_commit(napi_env env, napi_callback_info info);

// folderEntryUnlink(root, components, parentIdentity, entryIdentity): removes
// one non-directory name (any link count, or a reparse-point leaf itself)
// through the same verified walk (CAN-9912).
napi_value confined_folder_entry_unlink(napi_env env, napi_callback_info info);

// confinedWriteAtomic(root, expectedRootIdentity, directorySegments, filename,
//                     tempName, content, deadlineEpochMs[, cancelFlag]):
// executes the entire atomic file write lifecycle on a libuv worker thread
// (missing directory creation, exclusive temp file creation, write + flush,
// final cancel/deadline check immediately before handle-relative rename, and
// error-path temp + empty-directory disposal) strictly through verified
// directory handles opened from `root` matching `expectedRootIdentity` with
// FILE_OPEN_REPARSE_POINT (CAN-9905).
napi_value confined_write_atomic(napi_env env, napi_callback_info info);

#endif
