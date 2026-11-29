export type QrEcLevel = 'L' | 'M';

export interface QrMatrix {
  version: number;
  size: number;
  modules: boolean[][];
}

export interface QrRenderOptions {
  ecLevel?: QrEcLevel;
  quietZone?: number;
  pixelSize?: number;
}

interface VersionEcSpec {
  totalCodewords: number;
  ecCodewordsPerBlock: number;
  numBlocks: number;
}

// ISO/IEC 18004 Table 9 for Versions 1..15 (index 1..15), ECC Levels L and M
const VERSION_SPECS: Record<QrEcLevel, readonly (VersionEcSpec | null)[]> = {
  L: [
    null,
    { totalCodewords: 26, ecCodewordsPerBlock: 7, numBlocks: 1 }, // V1
    { totalCodewords: 44, ecCodewordsPerBlock: 10, numBlocks: 1 }, // V2
    { totalCodewords: 70, ecCodewordsPerBlock: 15, numBlocks: 1 }, // V3
    { totalCodewords: 100, ecCodewordsPerBlock: 20, numBlocks: 1 }, // V4
    { totalCodewords: 134, ecCodewordsPerBlock: 26, numBlocks: 1 }, // V5
    { totalCodewords: 172, ecCodewordsPerBlock: 18, numBlocks: 2 }, // V6
    { totalCodewords: 196, ecCodewordsPerBlock: 20, numBlocks: 2 }, // V7
    { totalCodewords: 242, ecCodewordsPerBlock: 24, numBlocks: 2 }, // V8
    { totalCodewords: 292, ecCodewordsPerBlock: 30, numBlocks: 2 }, // V9
    { totalCodewords: 346, ecCodewordsPerBlock: 18, numBlocks: 4 }, // V10
    { totalCodewords: 404, ecCodewordsPerBlock: 20, numBlocks: 4 }, // V11
    { totalCodewords: 466, ecCodewordsPerBlock: 24, numBlocks: 4 }, // V12
    { totalCodewords: 532, ecCodewordsPerBlock: 26, numBlocks: 4 }, // V13
    { totalCodewords: 581, ecCodewordsPerBlock: 30, numBlocks: 4 }, // V14
    { totalCodewords: 655, ecCodewordsPerBlock: 22, numBlocks: 6 }, // V15
  ],
  M: [
    null,
    { totalCodewords: 26, ecCodewordsPerBlock: 10, numBlocks: 1 }, // V1
    { totalCodewords: 44, ecCodewordsPerBlock: 16, numBlocks: 1 }, // V2
    { totalCodewords: 70, ecCodewordsPerBlock: 26, numBlocks: 1 }, // V3
    { totalCodewords: 100, ecCodewordsPerBlock: 18, numBlocks: 2 }, // V4
    { totalCodewords: 134, ecCodewordsPerBlock: 24, numBlocks: 2 }, // V5
    { totalCodewords: 172, ecCodewordsPerBlock: 16, numBlocks: 4 }, // V6
    { totalCodewords: 196, ecCodewordsPerBlock: 18, numBlocks: 4 }, // V7
    { totalCodewords: 242, ecCodewordsPerBlock: 22, numBlocks: 4 }, // V8
    { totalCodewords: 292, ecCodewordsPerBlock: 22, numBlocks: 5 }, // V9
    { totalCodewords: 346, ecCodewordsPerBlock: 26, numBlocks: 5 }, // V10
    { totalCodewords: 404, ecCodewordsPerBlock: 30, numBlocks: 5 }, // V11
    { totalCodewords: 466, ecCodewordsPerBlock: 22, numBlocks: 8 }, // V12
    { totalCodewords: 532, ecCodewordsPerBlock: 22, numBlocks: 9 }, // V13
    { totalCodewords: 581, ecCodewordsPerBlock: 24, numBlocks: 9 }, // V14
    { totalCodewords: 655, ecCodewordsPerBlock: 24, numBlocks: 10 }, // V15
  ],
};

// ISO/IEC 18004 Annex E alignment pattern center coordinates for Versions 1..15
const ALIGNMENT_CENTERS: readonly (readonly number[])[] = [
  [], // unused 0
  [], // V1
  [6, 18], // V2
  [6, 22], // V3
  [6, 26], // V4
  [6, 30], // V5
  [6, 34], // V6
  [6, 22, 38], // V7
  [6, 24, 42], // V8
  [6, 26, 46], // V9
  [6, 28, 50], // V10
  [6, 30, 54], // V11
  [6, 32, 58], // V12
  [6, 34, 62], // V13
  [6, 26, 46, 66], // V14
  [6, 26, 48, 70], // V15
];

const MAX_VERSION = 15;
const textEncoder = new TextEncoder();

// GF(256) arithmetic with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D)
function gfMul(a: number, b: number): number {
  let x = a;
  let y = b;
  let res = 0;
  for (let i = 0; i < 8; i++) {
    if ((y & 1) !== 0) {
      res ^= x;
    }
    const carry = (x & 0x80) !== 0;
    x = (x << 1) & 0xff;
    if (carry) {
      x ^= 0x1d;
    }
    y >>>= 1;
  }
  return res;
}

function reedSolomonGenerator(degree: number): Uint8Array {
  // Stores coefficients of g(x) = x^degree + c_0 x^(degree-1) + ... + c_(degree-1)
  const coeffs = new Uint8Array(degree);
  coeffs[degree - 1] = 1;

  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      coeffs[j] = gfMul(coeffs[j], root);
      if (j + 1 < degree) {
        coeffs[j] ^= coeffs[j + 1];
      }
    }
    root = gfMul(root, 0x02);
  }
  return coeffs;
}

export function reedSolomonRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = reedSolomonGenerator(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecLen - 1; j++) {
      rem[j] = rem[j + 1] ^ gfMul(gen[j], factor);
    }
    rem[ecLen - 1] = gfMul(gen[ecLen - 1], factor);
  }
  return rem;
}

function charCountBitsForByteMode(version: number): number {
  return version <= 9 ? 8 : 16;
}

function dataCodewordsCapacity(spec: VersionEcSpec): number {
  return spec.totalCodewords - spec.ecCodewordsPerBlock * spec.numBlocks;
}

function selectVersion(byteLen: number, ecLevel: QrEcLevel): number {
  const specs = VERSION_SPECS[ecLevel];
  for (let v = 1; v <= MAX_VERSION; v++) {
    const spec = specs[v]!;
    const dataBitsCapacity = dataCodewordsCapacity(spec) * 8;
    const neededBits = 4 + charCountBitsForByteMode(v) + byteLen * 8;
    if (neededBits <= dataBitsCapacity) {
      return v;
    }
  }
  throw new Error(`QR 数据过长（${byteLen} 字节），超出 Version ${MAX_VERSION} (${ecLevel}) 容量`);
}

function appendBits(bits: number[], val: number, len: number): void {
  for (let i = len - 1; i >= 0; i--) {
    bits.push((val >>> i) & 1);
  }
}

function buildDataCodewords(dataBytes: Uint8Array, version: number, totalDataCodewords: number): Uint8Array {
  const bits: number[] = [];
  // Byte mode indicator: 0100
  appendBits(bits, 0b0100, 4);
  // Character count indicator
  appendBits(bits, dataBytes.length, charCountBitsForByteMode(version));
  // Data bytes
  for (let i = 0; i < dataBytes.length; i++) {
    appendBits(bits, dataBytes[i], 8);
  }

  const totalDataBits = totalDataCodewords * 8;
  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, totalDataBits - bits.length);
  appendBits(bits, 0, terminatorLen);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  // Convert bits to bytes
  const out = new Uint8Array(totalDataCodewords);
  const byteCount = bits.length / 8;
  for (let i = 0; i < byteCount; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) {
      b = (b << 1) | bits[i * 8 + j];
    }
    out[i] = b;
  }

  // Alternating pad codewords 0xEC, 0x11
  let padToggle = 0;
  for (let i = byteCount; i < totalDataCodewords; i++) {
    out[i] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
  }
  return out;
}

function interleaveBlocks(dataCodewords: Uint8Array, spec: VersionEcSpec): Uint8Array {
  const { totalCodewords, ecCodewordsPerBlock, numBlocks } = spec;
  const numLongBlocks = totalCodewords % numBlocks;
  const numShortBlocks = numBlocks - numLongBlocks;
  const shortBlockTotalLen = Math.floor(totalCodewords / numBlocks);
  const shortDataLen = shortBlockTotalLen - ecCodewordsPerBlock;
  const longDataLen = shortDataLen + 1;

  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];

  let offset = 0;
  for (let i = 0; i < numBlocks; i++) {
    const len = i < numShortBlocks ? shortDataLen : longDataLen;
    const block = dataCodewords.subarray(offset, offset + len);
    offset += len;
    dataBlocks.push(block);
    eccBlocks.push(reedSolomonRemainder(block, ecCodewordsPerBlock));
  }

  const result = new Uint8Array(totalCodewords);
  let pos = 0;
  const maxDataLen = numLongBlocks > 0 ? longDataLen : shortDataLen;
  for (let i = 0; i < maxDataLen; i++) {
    for (let b = 0; b < numBlocks; b++) {
      if (i < dataBlocks[b].length) {
        result[pos++] = dataBlocks[b][i];
      }
    }
  }
  for (let i = 0; i < ecCodewordsPerBlock; i++) {
    for (let b = 0; b < numBlocks; b++) {
      result[pos++] = eccBlocks[b][i];
    }
  }
  return result;
}

function computeFormatBits(ecLevel: QrEcLevel, mask: number): number {
  // Format indicator bits: L = 01, M = 00
  const ecBits = ecLevel === 'L' ? 0b01 : 0b00;
  const data = (ecBits << 3) | (mask & 0b111);
  let rem = data;
  for (let i = 0; i < 10; i++) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i++) {
    rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  }
  return (version << 12) | rem;
}

function createMatrix(size: number): boolean[][] {
  return Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
}

function cloneMatrix(src: boolean[][]): boolean[][] {
  return src.map((row) => row.slice());
}

function drawFunctionPatterns(version: number, modules: boolean[][], isFunction: boolean[][]): void {
  const size = modules.length;

  const setFunc = (row: number, col: number, dark: boolean): void => {
    if (row >= 0 && row < size && col >= 0 && col < size) {
      modules[row][col] = dark;
      isFunction[row][col] = true;
    }
  };

  // Timing patterns (row 6 and col 6)
  for (let i = 0; i < size; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Finder patterns + 1-module white separator
  const drawFinder = (top: number, left: number): void => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const r = top + dy;
        const c = left + dx;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dy - 3), Math.abs(dx - 3));
        const dark = dist !== 2 && dist !== 4;
        setFunc(r, c, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version];
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) {
        continue;
      }
      const cy = centers[i];
      const cx = centers[j];
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dark = Math.max(Math.abs(dy), Math.abs(dx)) !== 1;
          setFunc(cy + dy, cx + dx, dark);
        }
      }
    }
  }

  // Dark module at (4 * version + 9, 8)
  setFunc(4 * version + 9, 8, true);

  // Reserve format info areas (filled with actual bits after masking)
  drawFormatInfo(modules, isFunction, 0);

  // Version info (Version 7+)
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(b, a, dark); // top-right
      setFunc(a, b, dark); // bottom-left
    }
  }
}

function drawFormatInfo(modules: boolean[][], isFunction: boolean[][], formatBits: number): void {
  const size = modules.length;
  const set = (row: number, col: number, bitIndex: number): void => {
    modules[row][col] = ((formatBits >>> bitIndex) & 1) !== 0;
    isFunction[row][col] = true;
  };

  // First copy around top-left finder
  for (let i = 0; i <= 5; i++) set(i, 8, i);
  set(7, 8, 6);
  set(8, 8, 7);
  set(8, 7, 8);
  for (let i = 9; i < 15; i++) set(8, 14 - i, i);

  // Second copy (top-right and bottom-left)
  for (let i = 0; i < 8; i++) set(8, size - 1 - i, i);
  for (let i = 8; i < 15; i++) set(size - 15 + i, 8, i);
}

function placeCodewords(modules: boolean[][], isFunction: boolean[][], codewords: Uint8Array): void {
  const size = modules.length;
  const totalBits = codewords.length * 8;
  let bitIndex = 0;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5;
    }
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const col = right - dx;
        if (!isFunction[row][col]) {
          let dark = false;
          if (bitIndex < totalBits) {
            const byteVal = codewords[bitIndex >>> 3];
            dark = ((byteVal >>> (7 - (bitIndex & 7))) & 1) !== 0;
            bitIndex++;
          }
          modules[row][col] = dark;
        }
      }
    }
    upward = !upward;
  }
}

function shouldMask(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function applyMask(modules: boolean[][], isFunction: boolean[][], mask: number): void {
  const size = modules.length;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunction[r][c] && shouldMask(mask, r, c)) {
        modules[r][c] = !modules[r][c];
      }
    }
  }
}

function calculatePenalty(modules: boolean[][]): number {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: Adjacent modules in row/col of same color (5+ -> 3 + len - 5)
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color (+3 each)
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const color = modules[r][c];
      if (
        color === modules[r][c + 1] &&
        color === modules[r + 1][c] &&
        color === modules[r + 1][c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 patterns with 4 light modules on either side (+40 each)
  const checkLine = (get: (i: number) => boolean): void => {
    for (let i = 0; i <= size - 11; i++) {
      const p1 =
        get(i) &&
        !get(i + 1) &&
        get(i + 2) &&
        get(i + 3) &&
        get(i + 4) &&
        !get(i + 5) &&
        get(i + 6) &&
        !get(i + 7) &&
        !get(i + 8) &&
        !get(i + 9) &&
        !get(i + 10);
      const p2 =
        !get(i) &&
        !get(i + 1) &&
        !get(i + 2) &&
        !get(i + 3) &&
        get(i + 4) &&
        !get(i + 5) &&
        get(i + 6) &&
        get(i + 7) &&
        get(i + 8) &&
        !get(i + 9) &&
        get(i + 10);
      if (p1 || p2) {
        penalty += 40;
      }
    }
  };

  for (let r = 0; r < size; r++) {
    checkLine((c) => modules[r][c]);
  }
  for (let c = 0; c < size; c++) {
    checkLine((r) => modules[r][c]);
  }

  // Rule 4: Balance of dark modules
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) darkCount++;
    }
  }
  const total = size * size;
  const k = Math.floor((Math.abs(darkCount * 20 - total * 10) + total - 1) / total) - 1;
  if (k > 0) {
    penalty += k * 10;
  }

  return penalty;
}

/**
 * Generates an ISO/IEC 18004 standard Byte-mode QR Code matrix (Versions 1..15, ECC L/M).
 */
export function generateQrMatrix(text: string, ecLevel: QrEcLevel = 'M'): QrMatrix {
  const dataBytes = textEncoder.encode(text);
  const version = selectVersion(dataBytes.length, ecLevel);
  const spec = VERSION_SPECS[ecLevel][version]!;
  const size = version * 4 + 17;

  const totalDataCodewords = dataCodewordsCapacity(spec);
  const dataCodewords = buildDataCodewords(dataBytes, version, totalDataCodewords);
  const finalCodewords = interleaveBlocks(dataCodewords, spec);

  const baseModules = createMatrix(size);
  const isFunction = createMatrix(size);
  drawFunctionPatterns(version, baseModules, isFunction);
  placeCodewords(baseModules, isFunction, finalCodewords);

  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules = baseModules;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = cloneMatrix(baseModules);
    applyMask(candidate, isFunction, mask);
    drawFormatInfo(candidate, isFunction, computeFormatBits(ecLevel, mask));
    const penalty = calculatePenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  // Ensure bestMask format info is written (already applied to bestModules)
  void bestMask;
  return { version, size, modules: bestModules };
}

/**
 * Renders a QR Code matrix onto an HTMLCanvasElement with high-contrast black/white modules
 * and a standard quiet zone (default 4 modules).
 */
export function renderQrToCanvas(
  canvas: HTMLCanvasElement,
  text: string,
  options: QrRenderOptions = {}
): void {
  const ecLevel = options.ecLevel ?? 'M';
  const quietZone = options.quietZone ?? 4;
  const pixelSize = Math.max(1, Math.floor(options.pixelSize ?? 4));

  const { size, modules } = generateQrMatrix(text, ecLevel);
  const totalModules = size + quietZone * 2;
  const canvasSize = totalModules * pixelSize;

  canvas.width = canvasSize;
  canvas.height = canvasSize;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('无法获取 Canvas 2D 渲染上下文');
  }

  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvasSize, canvasSize);

  ctx.fillStyle = '#000000';
  for (let r = 0; r < size; r++) {
    const y = (r + quietZone) * pixelSize;
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        ctx.fillRect((c + quietZone) * pixelSize, y, pixelSize, pixelSize);
      }
    }
  }
}
