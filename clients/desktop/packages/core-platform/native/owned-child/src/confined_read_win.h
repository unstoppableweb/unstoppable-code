#ifndef CANOPY_CONFINED_READ_WIN_H
#define CANOPY_CONFINED_READ_WIN_H

#include <node_api.h>

napi_value confined_read_file(napi_env env, napi_callback_info info);

napi_value confined_read_file_async(napi_env env, napi_callback_info info);

napi_value confined_read_window_async(napi_env env, napi_callback_info info);

napi_value confined_list_directory(napi_env env, napi_callback_info info);

napi_value transcript_root_identity_async(napi_env env,
                                          napi_callback_info info);

napi_value read_transcript_window_async(napi_env env, napi_callback_info info);

napi_value confined_folder_entry_commit(napi_env env, napi_callback_info info);

napi_value confined_folder_entry_unlink(napi_env env, napi_callback_info info);

napi_value confined_write_atomic(napi_env env, napi_callback_info info);

#endif
