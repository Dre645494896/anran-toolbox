// Optional one-shot probe. Sends only a locally generated, non-sensitive test image.
import { randomInt } from 'node:crypto';
import { deflateSync } from 'node:zlib';

const key = process.env.MUZE_API_KEY?.trim();
if (!key) {
  console.error('未配置 MUZE_API_KEY；未发送请求，图片审核应保持关闭。');
  process.exitCode = 2;
} else {
  const palette = [['红', [232, 32, 52]], ['绿', [28, 160, 48]], ['蓝', [34, 88, 228]], ['黄', [250, 216, 32]]];
  const left = randomInt(palette.length);
  let right = randomInt(palette.length - 1);
  if (right >= left) right++;
  const expected = palette[left][0] + palette[right][0];
  const width = 320, height = 160, stride = 1 + width * 3;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) raw.set(palette[x < width / 2 ? left : right][1], y * stride + x * 3 + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const png = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  try {
    const res = await fetch('https://api.muzeai.top/v1/chat/completions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(35_000),
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6-luna', stream: false, messages: [{ role: 'user', content: [
        { type: 'text', text: '图片左、右两半分别是什么颜色？每半只用一个汉字（红、绿、蓝、黄之一），按从左到右输出恰好两个字，不要标点或解释。若无法看到图片，输出无法识别。' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
      ] }] }),
    });
    if (!res.ok) throw new Error('upstream failed');
    const data = await res.json();
    if (data.choices?.[0]?.message?.content?.trim() !== expected) throw new Error('unexpected result');
    console.log('模型正确识别了测试图片的颜色位置。仍需用图文样张验收实际审核后，再打开图片开关。');
  } catch {
    console.error('未能确认模型正确读取测试图片；保持 REVIEW_IMAGE_ENABLED 关闭。');
    process.exitCode = 1;
  }
}

function chunk(type, data) {
  const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const payload = Buffer.concat([Buffer.from(type), data]);
  let crc = 0xffffffff;
  for (const byte of payload) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, payload, checksum]);
}
