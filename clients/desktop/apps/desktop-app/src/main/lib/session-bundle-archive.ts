import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import * as tar from 'tar';

const DEFAULT_EXTRACTION_LIMITS = {
  maxEntries: 10_000,
  maxExpandedBytes: 512 * 1024 * 1024,
} as const;

// Deflate cannot pass about 1032:1, so tar's default of 1000:1 can refuse a
// gzip export holding a long run of one character. The entry and
// expanded-size limits bound real entries; this cap only bounds the work of
// a stream in another format tar detects, such as zstd, which compresses far
// further.
const MAX_DECOMPRESSION_RATIO = 4096;

type ExtractionLimits = {
  maxEntries: number;
  maxExpandedBytes: number;
};

function createArchiveResourceGuard(
  limits: ExtractionLimits,
): (entry: tar.ReadEntry, parsedBytes?: number) => void {
  let entryCount = 0;
  let expandedBytes = 0;

  // tar does not surface PAX and GNU long-name records as entries. The
  // validation pass passes the parser offset, which counts those records and
  // skipped bodies, so they stay inside the expanded-size limit.
  return (entry, parsedBytes = 0): void => {
    if (entry.type === 'Link' || entry.type === 'SymbolicLink') {
      const linkType = entry.type === 'Link' ? 'hard link' : 'symbolic link';
      throw new Error(
        `Session bundle archive contains a forbidden ${linkType} entry: ${entry.path}`,
      );
    }

    entryCount += 1;
    if (entryCount > limits.maxEntries) {
      throw new Error(
        `Session bundle archive exceeds the ${limits.maxEntries} entry limit.`,
      );
    }

    if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new Error(
        `Session bundle archive contains an invalid entry (${entry.path}) size.`,
      );
    }
    expandedBytes += entry.size;
    if (
      Math.max(expandedBytes, parsedBytes + entry.size) >
      limits.maxExpandedBytes
    ) {
      throw new Error(
        `Session bundle archive exceeds the ${limits.maxExpandedBytes} byte expanded-size limit.`,
      );
    }
  };
}

async function validateArchive(
  gzPath: string,
  limits: ExtractionLimits,
): Promise<void> {
  const guardEntry = createArchiveResourceGuard(limits);
  const reader = new tar.TarReader(createReadStream(gzPath), {
    strict: true,
    maxDecompressionRatio: MAX_DECOMPRESSION_RATIO,
  });
  // The parser offset counts every block it consumed: headers, entry bodies,
  // metadata and ignored records, and the end-of-archive block. Each record
  // starts with one header block, so the blocks outside yielded entry bodies
  // bound the record count, including the records the reader never yields.
  let bodyBlocks = 0;
  const guardRecords = (endBlocks: number): void => {
    const parsedBytes = reader.parser.offset;
    if (parsedBytes > limits.maxExpandedBytes) {
      throw new Error(
        `Session bundle archive exceeds the ${limits.maxExpandedBytes} byte expanded-size limit.`,
      );
    }
    if (parsedBytes / 512 - bodyBlocks - endBlocks > limits.maxEntries) {
      throw new Error(
        `Session bundle archive exceeds the ${limits.maxEntries} entry limit.`,
      );
    }
  };
  // Iterating the reader would parse every metadata record before the next
  // entry. poll() parses only the input already read, and fill() reads one
  // chunk of at most 64 KiB, so checking after each step stops the read
  // within one chunk of a limit.
  try {
    for (;;) {
      const entry = reader.poll();
      if (entry) {
        guardEntry(entry, reader.parser.offset);
        guardRecords(0);
        bodyBlocks += Math.ceil(entry.size / 512);
        continue;
      }
      guardRecords(1);
      if (entry === null) break;
      await reader.fill();
    }
  } finally {
    await reader.return();
  }
}

export async function packSessionBundle(
  bundleDir: string,
  outFile: string,
): Promise<{ sizeBytes: number; contentHash: string }> {
  const entries = (await readdir(bundleDir)).sort();
  await tar.create(
    {
      gzip: true,
      portable: true,
      cwd: bundleDir,
      file: outFile,
    },
    entries,
  );

  const [archiveStats, archiveBytes] = await Promise.all([
    stat(outFile),
    readFile(outFile),
  ]);
  return {
    sizeBytes: archiveStats.size,
    contentHash: createHash('sha256').update(archiveBytes).digest('hex'),
  };
}

export async function unpackSessionBundle(
  gzPath: string,
  destDir: string,
  limits: ExtractionLimits = DEFAULT_EXTRACTION_LIMITS,
): Promise<void> {
  // Validate the complete archive before writing any attacker-controlled data
  // to disk. The extraction pass repeats the guard so a changed archive cannot
  // bypass the limits between validation and extraction.
  await validateArchive(gzPath, limits);
  const guardEntry = createArchiveResourceGuard(limits);
  await tar.extract({
    file: gzPath,
    cwd: destDir,
    strict: true,
    maxDecompressionRatio: MAX_DECOMPRESSION_RATIO,
    preservePaths: false,
    onEntry: (entry) => {
      guardEntry(entry);
    },
  });
}
