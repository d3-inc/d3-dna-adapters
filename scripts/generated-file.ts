import { readFile, writeFile } from 'node:fs/promises';

export interface GeneratedFile {
  /** Where the file is committed. */
  output: URL;
  /** Its path from the repo root, for messages. */
  path: string;
  /** A fresh build of it. */
  generated: string;
  /** What it is built from, and the command that rebuilds it. */
  source: string;
  command: string;
  sizeReport: string;
}

/** With `--check`, fails when the committed file differs from a fresh build; otherwise writes the build. */
export async function checkOrWrite(file: GeneratedFile): Promise<void> {
  if (!process.argv.includes('--check')) {
    await writeFile(file.output, file.generated);
    console.log(`wrote ${file.path} (${file.sizeReport})`);
    return;
  }

  const committed = await readFile(file.output, 'utf8').catch(() => '');
  if (committed !== file.generated) {
    console.error(
      `${file.path} is stale: it does not match a fresh build of\n` +
        `${file.source}. Run \`${file.command}\` and commit the result.`
    );
    process.exit(1);
  }

  console.log(`${file.path.split('/').at(-1)} is current (${file.sizeReport})`);
}
