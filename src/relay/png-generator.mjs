/**
 * 零原生编译依赖动态高清 PNG 生成器（基于 Node 内置 node:zlib）
 * 每次实时生成一张 264×96 像素的高对比度防吞图测试卡：
 * - 左侧为 68×68 随机高饱和纯色几何色块（红 / 绿 / 蓝）
 * - 右侧白底黑字采用 7×11 矢量感点阵字模（5× 整数像素放大 = 单字 35×55 px，真斜线抗混淆）
 * PNG 压缩后仅 ~450-700 字节，配合 detail:"high" 单 Tile 原生分辨率，零 OCR 歧义且 100% 抓获静默吞图！
 */
import { deflateSync } from 'node:zlib';
import { randomInt } from 'node:crypto';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

// 7×11 高辨识度印刷体点阵字模（真斜线区分 2/3/4/5/6/7/8/9，彻底杜绝 7 段数码管 2↔3、6↔8 混淆）
const BITMAP_GLYPHS_7X11 = {
  2: [
    '.#####.',
    '##...##',
    '.....##',
    '.....##',
    '....##.',
    '...##..',
    '..##...',
    '.##....',
    '##.....',
    '#######',
    '#######',
  ],
  3: [
    '.#####.',
    '##...##',
    '.....##',
    '.....##',
    '..####.',
    '..####.',
    '.....##',
    '.....##',
    '.....##',
    '##...##',
    '.#####.',
  ],
  4: [
    '....##.',
    '...###.',
    '..####.',
    '.##.##.',
    '##..##.',
    '##..##.',
    '#######',
    '#######',
    '....##.',
    '....##.',
    '....##.',
  ],
  5: [
    '#######',
    '#######',
    '##.....',
    '##.....',
    '######.',
    '##...##',
    '.....##',
    '.....##',
    '.....##',
    '##...##',
    '.#####.',
  ],
  6: [
    '..####.',
    '.##....',
    '##.....',
    '##.....',
    '######.',
    '##...##',
    '##...##',
    '##...##',
    '##...##',
    '##...##',
    '.#####.',
  ],
  7: [
    '#######',
    '#######',
    '.....##',
    '....##.',
    '....##.',
    '...##..',
    '...##..',
    '..##...',
    '..##...',
    '..##...',
    '..##...',
  ],
  8: [
    '.#####.',
    '##...##',
    '##...##',
    '##...##',
    '.#####.',
    '.#####.',
    '##...##',
    '##...##',
    '##...##',
    '##...##',
    '.#####.',
  ],
  9: [
    '.#####.',
    '##...##',
    '##...##',
    '##...##',
    '##...##',
    '.######',
    '.....##',
    '.....##',
    '....##.',
    '...##..',
    '.###...',
  ],
};

const COLOR_SWATCHES = [
  { id: 'RED', zh: '红', aliases: ['red', '红', '红色', 'crimson', 'scarlet'], rgb: [225, 29, 46] },
  { id: 'GREEN', zh: '绿', aliases: ['green', '绿', '绿色', 'emerald'], rgb: [22, 163, 74] },
  { id: 'BLUE', zh: '蓝', aliases: ['blue', '蓝', '蓝色', 'cobalt', 'navy'], rgb: [37, 99, 235] },
];

export function generateVisionCanaryPng() {
  const width = 264;
  const height = 96;
  const colorSpec = COLOR_SWATCHES[randomInt(0, COLOR_SWATCHES.length)];
  // 选用几何轮廓差异最大的数字集合
  const pool = [2, 3, 4, 5, 6, 7, 8, 9];
  const digits = [
    pool[randomInt(0, pool.length)],
    pool[randomInt(0, pool.length)],
    pool[randomInt(0, pool.length)],
  ];
  const digitsCode = digits.join('');

  // RGB24 扫描线，每行首字节 filter=0
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height, 255);

  const setPixel = (x, y, r, g, b) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const idx = y * stride + 1 + x * 3;
    raw[idx] = r;
    raw[idx + 1] = g;
    raw[idx + 2] = b;
  };

  const fillRect = (x0, y0, w, h, r, g, b) => {
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        setPixel(x, y, r, g, b);
      }
    }
  };

  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
  }

  // 外框细灰边
  fillRect(0, 0, width, 2, 212, 212, 216);
  fillRect(0, height - 2, width, 2, 212, 212, 216);
  fillRect(0, 0, 2, height, 212, 212, 216);
  fillRect(width - 2, 0, 2, height, 212, 212, 216);

  // 左侧 68×68 纯色几何色卡 + 2px 深墨描边，与右侧字符保持 26px 充足白底隔离带
  const [cr, cg, cb] = colorSpec.rgb;
  fillRect(14, 12, 72, 72, 30, 30, 34);
  fillRect(16, 14, 68, 68, cr, cg, cb);

  // 右侧绘制 3 位 5× 放大印刷体数字 (单字 35×55 px，字距 14 px)
  const scale = 5;
  const drawBitmapDigit = (digit, ox, oy) => {
    const rows = BITMAP_GLYPHS_7X11[digit];
    if (!rows) return;
    for (let r = 0; r < rows.length; r++) {
      const line = rows[r];
      for (let c = 0; c < line.length; c++) {
        if (line[c] === '#') {
          fillRect(ox + c * scale, oy + r * scale, scale, scale, 15, 15, 18);
        }
      }
    }
  };

  digits.forEach((d, idx) => {
    drawBitmapDigit(d, 112 + idx * 47, 20);
  });

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth 8
  ihdr[9] = 2; // color type 2 (Truecolor RGB)
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idatData = deflateSync(raw, { level: 9 });
  const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const pngBuf = Buffer.concat([
    pngSig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idatData),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);

  return {
    dataUrl: `data:image/png;base64,${pngBuf.toString('base64')}`,
    byteLength: pngBuf.length,
    width,
    height,
    expectedColorId: colorSpec.id,
    expectedColorZh: colorSpec.zh,
    colorAliases: colorSpec.aliases,
    expectedDigits: digitsCode,
  };
}
