'use strict';

/**
 * 最小 QR 码编码器(字节模式)—— 零依赖,给共享页面生成本机地址二维码。
 *
 * 只覆盖版本 1-10 与纠错等级 L/M/Q/H:局域网 URL 最短也有 20 来个字符,
 * 版本 2-3 就够,放宽到 10 是为了顺手支持较长的自定义域名。
 *
 * 分块表、格式信息、版本信息按 ISO/IEC 18004;掩码与罚分选优与主流实现一致。
 */

// 每版总码字数(数据 + 纠错)
const TOTAL_CODEWORDS = [
  0,
  26, 44, 70, 100, 134, 172, 196, 242, 292, 346,
];

// 每版每等级的纠错码字总数,按 L M Q H 排列
const EC_CODEWORDS = [
  7, 10, 13, 17,
  10, 16, 22, 28,
  15, 26, 36, 44,
  20, 36, 52, 64,
  26, 48, 72, 88,
  36, 64, 96, 112,
  40, 72, 108, 130,
  48, 88, 132, 156,
  60, 110, 160, 192,
  72, 130, 192, 224,
];

// 每版每等级的纠错块数,按 L M Q H 排列
const EC_BLOCKS = [
  1, 1, 1, 1,
  1, 1, 1, 1,
  1, 1, 2, 2,
  1, 2, 2, 4,
  1, 2, 4, 4,
  2, 4, 4, 4,
  2, 4, 6, 5,
  2, 4, 6, 6,
  2, 5, 8, 8,
  4, 5, 8, 8,
];

// 数据区末尾的余数位(不承载数据,留空)
const REMAINDER_BITS = [0, 0, 7, 7, 7, 7, 7, 0, 0, 0, 0];

// 对齐图案的中心坐标
const ALIGNMENT_CENTERS = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

const ECL = { L: 0, M: 1, Q: 2, H: 3 };
// 格式信息里的纠错等级编码
const ECL_FORMAT_BITS = [1, 0, 3, 2];

/* ---------- GF(256) ---------- */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

/* ---------- Reed-Solomon ---------- */

/** 生成多项式 (x - α^0)(x - α^1)…(x - α^(degree-1)),首项为最高次系数 */
function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i]);
    }
    poly = next;
  }
  return poly;
}

/** 对一个数据块算纠错码字 */
function rsEncode(data, ecCount) {
  const gen = rsGenerator(ecCount);
  const buffer = new Uint8Array(data.length + ecCount);
  buffer.set(data);
  for (let i = 0; i < data.length; i += 1) {
    const factor = buffer[i];
    if (factor === 0) continue;
    for (let j = 0; j < gen.length; j += 1) {
      buffer[i + j] ^= gfMul(gen[j], factor);
    }
  }
  return buffer.slice(data.length);
}

/* ---------- 位缓冲 ---------- */

class BitBuffer {
  constructor() {
    this.bits = [];
  }

  put(value, length) {
    for (let i = length - 1; i >= 0; i -= 1) this.bits.push((value >>> i) & 1);
  }

  get length() {
    return this.bits.length;
  }
}

/* ---------- 编码 ---------- */

function charCountBits(version) {
  return version <= 9 ? 8 : 16;
}

/** 字节模式下,某版本某等级能装多少字节 */
function byteCapacity(version, ecl) {
  const dataCodewords = TOTAL_CODEWORDS[version] - EC_CODEWORDS[(version - 1) * 4 + ecl];
  const usable = dataCodewords * 8 - 4 - charCountBits(version);
  return Math.floor(usable / 8);
}

function pickVersion(byteLength, ecl) {
  for (let v = 1; v < TOTAL_CODEWORDS.length; v += 1) {
    if (byteCapacity(v, ecl) >= byteLength) return v;
  }
  throw new Error('qr: 内容过长,超出版本 10 的容量');
}

/** 生成数据码字(含纠错码字,已交织) */
function buildCodewords(text, version, ecl) {
  const bytes = Buffer.from(text, 'utf8');
  const dataCodewords = TOTAL_CODEWORDS[version] - EC_CODEWORDS[(version - 1) * 4 + ecl];
  const totalBits = dataCodewords * 8;

  const buffer = new BitBuffer();
  buffer.put(0b0100, 4); // 字节模式
  buffer.put(bytes.length, charCountBits(version));
  for (const byte of bytes) buffer.put(byte, 8);

  if (buffer.length + 4 <= totalBits) buffer.put(0, 4);
  while (buffer.length % 8 !== 0) buffer.bits.push(0);
  for (let i = 0; buffer.length < totalBits; i += 1) buffer.put(i % 2 ? 0x11 : 0xec, 8);

  const payload = new Uint8Array(dataCodewords);
  for (let i = 0; i < buffer.bits.length; i += 1) {
    if (buffer.bits[i]) payload[i >>> 3] |= 0x80 >>> (i & 7);
  }

  const blockCount = EC_BLOCKS[(version - 1) * 4 + ecl];
  const group2 = TOTAL_CODEWORDS[version] % blockCount;
  const group1 = blockCount - group2;
  const perBlockTotal = Math.floor(TOTAL_CODEWORDS[version] / blockCount);
  const perBlockData = Math.floor(dataCodewords / blockCount);
  const ecPerBlock = perBlockTotal - perBlockData;

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let b = 0; b < blockCount; b += 1) {
    const size = b < group1 ? perBlockData : perBlockData + 1;
    const block = payload.slice(offset, offset + size);
    offset += size;
    dataBlocks.push(block);
    ecBlocks.push(rsEncode(block, ecPerBlock));
  }

  // 交织:先按块序取第 i 个数据码字,再按块序取第 i 个纠错码字
  const result = [];
  const maxData = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxData; i += 1) {
    for (const block of dataBlocks) if (i < block.length) result.push(block[i]);
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const block of ecBlocks) result.push(block[i]);
  }
  return { codewords: result, remainderBits: REMAINDER_BITS[version] };
}

/* ---------- 矩阵 ---------- */

function createMatrix(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));

  const setFunction = (x, y, dark) => {
    modules[y][x] = dark;
    reserved[y][x] = true;
  };

  // 定位图案 + 分隔符
  const finder = (originX, originY) => {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) {
        const x = originX + dx;
        const y = originY + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        const dist = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
        setFunction(x, y, dist !== 2 && dist <= 3);
      }
    }
  };
  finder(0, 0);
  finder(size - 7, 0);
  finder(0, size - 7);

  // 定时图案
  for (let i = 8; i < size - 8; i += 1) {
    setFunction(i, 6, i % 2 === 0);
    setFunction(6, i, i % 2 === 0);
  }

  // 对齐图案
  const centers = ALIGNMENT_CENTERS[version];
  for (const cy of centers) {
    for (const cx of centers) {
      const nearFinder =
        (cx === 6 && cy === 6) ||
        (cx === 6 && cy === size - 7) ||
        (cx === size - 7 && cy === 6);
      if (nearFinder) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          setFunction(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  // 预留格式信息区
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      reserved[8][i] = true;
      reserved[i][8] = true;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8][size - 1 - i] = true;
    reserved[size - 1 - i][8] = true;
  }
  setFunction(8, size - 8, true); // 固定黑模块

  // 版本信息区(版本 7 起)
  if (version >= 7) {
    for (let i = 0; i < 18; i += 1) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      reserved[b][a] = true;
      reserved[a][b] = true;
    }
  }

  return { modules, reserved, size };
}

function placeData(matrix, codewords, remainderBits) {
  const { modules, reserved, size } = matrix;
  const bits = [];
  for (const codeword of codewords) {
    for (let i = 7; i >= 0; i -= 1) bits.push((codeword >>> i) & 1);
  }
  for (let i = 0; i < remainderBits; i += 1) bits.push(0);

  let index = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // 跳过竖直定时列
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (reserved[y][x]) continue;
        if (index < bits.length) modules[y][x] = bits[index] === 1;
        index += 1;
      }
    }
  }
}

const MASK_FUNCTIONS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x, y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function applyMask(matrix, mask) {
  const { modules, reserved, size } = matrix;
  const fn = MASK_FUNCTIONS[mask];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (reserved[y][x]) continue;
      if (fn(x, y)) modules[y][x] = !modules[y][x];
    }
  }
}

/** 格式信息:5 位数据 + BCH(15,5),再与 0x5412 异或 */
function formatBits(ecl, mask) {
  const data = (ECL_FORMAT_BITS[ecl] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function drawFormat(matrix, ecl, mask) {
  const { modules, size } = matrix;
  const bits = formatBits(ecl, mask);
  const bit = (i) => ((bits >>> i) & 1) === 1;

  // 左上角一份:0-5 在 x=8 竖列,6/7 在拐角,8 在 y=8 横排,9-14 续横排
  for (let i = 0; i <= 5; i += 1) modules[i][8] = bit(i);
  modules[7][8] = bit(6);
  modules[8][8] = bit(7);
  modules[8][7] = bit(8);
  for (let i = 9; i < 15; i += 1) modules[8][14 - i] = bit(i);

  // 第二份:0-7 在 y=8 横排,8-14 在 x=8 竖列
  for (let i = 0; i < 8; i += 1) modules[8][size - 1 - i] = bit(i);
  for (let i = 8; i < 15; i += 1) modules[size - 15 + i][8] = bit(i);
  modules[size - 8][8] = true; // 固定黑模块
}

/** 版本信息:6 位版本号 + BCH(18,6) */
function versionBits(version) {
  let rem = version;
  for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

function drawVersion(matrix, version) {
  const { modules, size } = matrix;
  if (version < 7) return;
  const bits = versionBits(version);
  for (let i = 0; i < 18; i += 1) {
    const dark = ((bits >>> i) & 1) === 1;
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    modules[b][a] = dark;
    modules[a][b] = dark;
  }
}

/* ---------- 掩码罚分 ---------- */

const PENALTY_N1 = 3;
const PENALTY_N2 = 3;
const PENALTY_N3 = 40;
const PENALTY_N4 = 10;

/** 把一段游程长度压进 7 格历史,便于识别 1:1:3:1:1 样式 */
function addRunHistory(runLength, history, size) {
  if (history[0] === 0) runLength += size; // 首段前面补一段浅色边界
  history.pop();
  history.unshift(runLength);
}

/** 统计历史里匹配到的 1:1:3:1:1 样式个数(前后各够 4 倍宽度才计) */
function countFinderPatterns(history) {
  const n = history[1];
  const core =
    n > 0 &&
    history[2] === n &&
    history[3] === n * 3 &&
    history[4] === n &&
    history[5] === n;
  return (
    (core && history[0] >= n * 4 && history[6] >= n ? 1 : 0) +
    (core && history[6] >= n * 4 && history[0] >= n ? 1 : 0)
  );
}

function penalty(modules, size) {
  let result = 0;

  const scanLine = (get) => {
    let runColor = false;
    let runLength = 0;
    const history = [0, 0, 0, 0, 0, 0, 0];
    for (let i = 0; i < size; i += 1) {
      if (get(i) === runColor) {
        runLength += 1;
        if (runLength === 5) result += PENALTY_N1;
        else if (runLength > 5) result += 1;
      } else {
        addRunHistory(runLength, history, size);
        if (!runColor) result += countFinderPatterns(history) * PENALTY_N3;
        runColor = get(i);
        runLength = 1;
      }
    }
    // 收尾:末段按深色处理,再补一段浅色边界后统计
    if (runColor) {
      addRunHistory(runLength, history, size);
      runLength = 0;
    }
    runLength += size;
    addRunHistory(runLength, history, size);
    result += countFinderPatterns(history) * PENALTY_N3;
  };

  for (let y = 0; y < size; y += 1) scanLine((x) => modules[y][x]);
  for (let x = 0; x < size; x += 1) scanLine((y) => modules[y][x]);

  // 2x2 同色块
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const v = modules[y][x];
      if (v === modules[y][x + 1] && v === modules[y + 1][x] && v === modules[y + 1][x + 1]) {
        result += PENALTY_N2;
      }
    }
  }

  // 黑白比例偏离 50%
  let dark = 0;
  for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) if (modules[y][x]) dark += 1;
  const total = size * size;
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  result += k * PENALTY_N4;

  return result;
}

/* ---------- 对外接口 ---------- */

/**
 * 把文本编码成 QR 码矩阵。
 * @param {string} text - 要编码的内容(UTF-8 字节模式)。
 * @param {object} [options] - 选项。
 * @param {'L'|'M'|'Q'|'H'} [options.ecl] - 纠错等级,默认 M。
 * @returns {{ matrix: boolean[][], version: number, size: number }} 矩阵(1 = 深色)。
 */
function encode(text, options = {}) {
  const ecl = ECL[options.ecl ?? 'M'] ?? ECL.M;
  const bytes = Buffer.byteLength(text, 'utf8');
  const version = pickVersion(bytes, ecl);
  const { codewords, remainderBits } = buildCodewords(text, version, ecl);

  const matrix = createMatrix(version);
  placeData(matrix, codewords, remainderBits);

  let best = null;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = {
      modules: matrix.modules.map((row) => row.slice()),
      reserved: matrix.reserved,
      size: matrix.size,
    };
    applyMask(candidate, mask);
    drawFormat(candidate, ecl, mask);
    drawVersion(candidate, version);
    const score = penalty(candidate.modules, candidate.size);
    if (best === null || score < best.score) best = { score, candidate, mask };
  }

  return { matrix: best.candidate.modules, version, size: matrix.size, mask: best.mask };
}

/**
 * 把 QR 矩阵渲染成 SVG。
 * @param {boolean[][]} matrix - 模块矩阵。
 * @param {object} [options] - 选项。
 * @param {number} [options.scale] - 每个模块的像素边长,默认 8。
 * @param {number} [options.margin] - 静区(白边)模块数,默认 4。
 * @param {string} [options.dark] - 深色填充,默认 #000。
 * @param {string} [options.light] - 浅色填充,默认 #fff。
 * @returns {string} SVG 文本。
 */
function renderSvg(matrix, options = {}) {
  const scale = options.scale ?? 8;
  const margin = options.margin ?? 4;
  const dark = options.dark ?? '#000';
  const light = options.light ?? '#fff';
  const size = matrix.length;
  const view = size + margin * 2;
  const pixels = view * scale;

  let path = '';
  for (let y = 0; y < size; y += 1) {
    let run = 0;
    for (let x = 0; x <= size; x += 1) {
      if (x < size && matrix[y][x]) {
        run += 1;
        continue;
      }
      if (run > 0) {
        path += `M${x - run + margin} ${y + margin}h${run}v1h-${run}z`;
        run = 0;
      }
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${pixels}" height="${pixels}" ` +
    `viewBox="0 0 ${view} ${view}" shape-rendering="crispEdges">` +
    `<rect width="${view}" height="${view}" fill="${light}"/>` +
    `<path d="${path}" fill="${dark}"/></svg>`
  );
}

module.exports = { encode, renderSvg, byteCapacity, pickVersion };
