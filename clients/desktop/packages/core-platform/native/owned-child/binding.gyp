{
  'targets': [
    {
      'target_name': 'core_owned_child',
      'sources': [
        'src/owned_child_win.c',
        'src/confined_read_win.c',
        'src/recycle_item_win.c',
        'src/migration_image_win.c',
        'src/migration_fs_win.c',
      ],
      'defines': ['NAPI_VERSION=8'],
      'libraries': ['advapi32.lib', 'ole32.lib', 'shell32.lib', 'uuid.lib', 'wintrust.lib', 'crypt32.lib'],
      'conditions': [
        ['OS!="win"', {
          'type': 'none',
          'sources!': [
            'src/owned_child_win.c',
            'src/confined_read_win.c',
            'src/recycle_item_win.c',
            'src/migration_image_win.c',
            'src/migration_fs_win.c',
          ],
          'libraries!': ['advapi32.lib', 'ole32.lib', 'shell32.lib', 'uuid.lib', 'wintrust.lib', 'crypt32.lib'],
        }],
      ],
    },
  ],
}
