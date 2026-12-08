import { spawnSync } from 'node:child_process';
import { link, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';

const pdf = await PDFDocument.create();
pdf.addPage().drawText('Synthetic qpdf build check');
const bytes = await pdf.save({ useObjectStreams: false });
const directory = await mkdtemp(join(tmpdir(), 'anran-qpdf-build-'));
try {
  const source = join(directory, 'source');
  const sourcePdf = `${source}.pdf`;
  await writeFile(source, bytes, { mode: 0o600 });
  await link(source, sourcePdf);

  for (const path of [tmpdir(), directory, source, sourcePdf, '/usr/bin/qpdf']) {
    const info = await stat(path);
    console.log('[qpdf build filesystem]', JSON.stringify({ path, uid: info.uid, gid: info.gid,
      mode: (info.mode & 0o7777).toString(8), inode: info.ino }));
  }
  console.log('[qpdf build identity]', JSON.stringify({ uid: process.getuid(), euid: process.geteuid(),
    gid: process.getgid(), egid: process.getegid(), groups: process.getgroups() }));
  const check = spawnSync('/bin/sh', ['-c', 'id; namei -l "$1" "$2"; ulimit -v 327680 || exit 125; id; exec /usr/bin/qpdf "$1" --check',
    'qpdf-build', source, sourcePdf], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  const checkPdf = spawnSync('/bin/sh', ['-c', 'ulimit -v 327680 || exit 125; id; exec /usr/bin/qpdf "$1" --check',
    'qpdf-build', sourcePdf], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  for (const [name, result] of [['source', check], ['source.pdf', checkPdf]]) {
    console.log('[qpdf same inode]', JSON.stringify({ name, status: result.status, signal: result.signal,
      stdout: result.stdout, stderr: result.stderr }));
  }
  if (process.argv.includes('--require-readable') && (check.status !== 0 || checkPdf.status !== 0)) {
    process.exitCode = 1;
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
