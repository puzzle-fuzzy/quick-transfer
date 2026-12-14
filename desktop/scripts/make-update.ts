import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';

// Usage: bun desktop/scripts/make-update.ts VERSION RELEASE_DIR NOTES_FILE
// RELEASE_DIR contains only public packages, *.sig and this generated metadata.
const [version, directory, notesFile] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || !directory || !notesFile) throw new Error('需要版本、发布目录及更新说明文件');
const artifacts: Record<string, string> = {
  'darwin-aarch64': `quick-transfer_${version}_macos-aarch64.app.tar.gz`,
  'windows-x86_64': `quick-transfer_${version}_windows-x64-setup.exe`,
};
const platforms: Record<string, { url: string; signature: string }> = {};
const checksums: { file: string; size: number; sha256: string }[] = [];
for (const [platform, filename] of Object.entries(artifacts)) {
  const file = Bun.file(join(directory, filename));
  if (!(await file.exists())) continue;
  const signature = (await Bun.file(join(directory, `${filename}.sig`)).text()).trim();
  if (!signature || !/^[A-Za-z0-9+/=\r\n]+$/.test(signature)) throw new Error(`签名无效: ${filename}`);
  const decoded = Buffer.from(signature, 'base64').toString('utf8');
  if (!decoded.split("\n").some(line => line.startsWith("trusted comment: ") && line.split(/\s+/).includes(`version:${version}`))) throw new Error(`签名未绑定版本 ${version}: ${filename}`);
  const data = new Uint8Array(await file.arrayBuffer());
  checksums.push({ file: filename, size: data.byteLength, sha256: createHash('sha256').update(data).digest('hex') });
  platforms[platform] = { url: `https://transfer.yxswy.com/desktop/downloads/${encodeURIComponent(basename(filename))}`, signature };
}
const diskImage = `quick-transfer_${version}_macos-aarch64.dmg`;
const image = Bun.file(join(directory, diskImage));
if (await image.exists()) {
  const data = new Uint8Array(await image.arrayBuffer());
  checksums.push({ file: diskImage, size: data.byteLength, sha256: createHash('sha256').update(data).digest('hex') });
}
if (!Object.keys(platforms).length) throw new Error('发布目录没有实际平台产物');
const metadata = { version, notes: (await Bun.file(notesFile).text()).trim(), pub_date: new Date().toISOString(), platforms };
await Bun.write(join(directory, 'latest.json'), JSON.stringify(metadata, null, 2) + '\n');
await Bun.write(join(directory, 'checksums.json'), JSON.stringify({version, artifacts:checksums}, null, 2) + '\n');
console.log(JSON.stringify({ version, platforms: Object.keys(platforms), artifacts: checksums }));
