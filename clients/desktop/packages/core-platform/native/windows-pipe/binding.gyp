{
  'targets': [
    {
      'target_name': 'windows_pipe_security',
      'sources': ['src/pipe_security.c'],
      'defines': ['NAPI_VERSION=8', '_WIN32_WINNT=0x0602'],
      'libraries': ['advapi32.lib'],
      'conditions': [
        ['OS!="win"', {
          'type': 'none',
          'sources!': ['src/pipe_security.c'],
          'libraries!': ['advapi32.lib'],
        }],
      ],
    },
  ],
}
