import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateQrMatrix, reedSolomonRemainder, renderQrToCanvas } from './qr.ts';
import { buildPairingUrl } from './pairing.ts';

function gfMul(a: number, b: number): number {
  let x = a;
  let y = b;
  let res = 0;
  for (let i = 0; i < 8; i++) {
    if ((y & 1) !== 0) res ^= x;
    const carry = (x & 0x80) !== 0;
    x = (x << 1) & 0xff;
    if (carry) x ^= 0x1d;
    y >>>= 1;
  }
  return res;
}

function assertFinderAt(modules: boolean[][], top: number, left: number): void {
  for (let dy = 0; dy < 7; dy++) {
    for (let dx = 0; dx < 7; dx++) {
      const dist = Math.max(Math.abs(dy - 3), Math.abs(dx - 3));
      const expected = dist !== 2;
      assert.equal(
        modules[top + dy][left + dx],
        expected,
        `Finder mismatch at (${top + dy}, ${left + dx})`
      );
    }
  }
}

function readFormatBitsCopy1(modules: boolean[][]): number {
  let bits = 0;
  for (let i = 0; i <= 5; i++) if (modules[i][8]) bits |= 1 << i;
  if (modules[7][8]) bits |= 1 << 6;
  if (modules[8][8]) bits |= 1 << 7;
  if (modules[8][7]) bits |= 1 << 8;
  for (let i = 9; i < 15; i++) if (modules[8][14 - i]) bits |= 1 << i;
  return bits;
}

function readFormatBitsCopy2(modules: boolean[][]): number {
  const size = modules.length;
  let bits = 0;
  for (let i = 0; i < 8; i++) if (modules[8][size - 1 - i]) bits |= 1 << i;
  for (let i = 8; i < 15; i++) if (modules[size - 15 + i][8]) bits |= 1 << i;
  return bits;
}

function bchFormatSyndrome(rawFormatBits: number): number {
  const unmasked = rawFormatBits ^ 0x5412;
  let rem = unmasked;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return rem;
}

function readVersionBitsTopRight(modules: boolean[][]): number {
  const size = modules.length;
  let bits = 0;
  for (let i = 0; i < 18; i++) {
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    if (modules[b][a]) bits |= 1 << i;
  }
  return bits;
}

function readVersionBitsBottomLeft(modules: boolean[][]): number {
  const size = modules.length;
  let bits = 0;
  for (let i = 0; i < 18; i++) {
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    if (modules[a][b]) bits |= 1 << i;
  }
  return bits;
}

function bchVersionSyndrome(versionBits: number): number {
  let rem = versionBits;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return rem;
}

describe('QR Code ISO/IEC 18004 encoder', () => {
  it('selects expected versions and matrix sizes (V1=21, V11=61, etc.)', () => {
    const v1 = generateQrMatrix('HELLO', 'M');
    assert.equal(v1.version, 1);
    assert.equal(v1.size, 21);
    assert.equal(v1.modules.length, 21);
    assert.equal(v1.modules[0].length, 21);

    // V11-M byte capacity is 251 bytes (V10-M is 213 bytes)
    const v11 = generateQrMatrix('A'.repeat(230), 'M');
    assert.equal(v11.version, 11);
    assert.equal(v11.size, 61);
  });

  it('draws valid Finder patterns, Timing patterns, and Dark module', () => {
    const qr = generateQrMatrix('CursorCast QR test', 'M');
    const { size, version, modules } = qr;

    assertFinderAt(modules, 0, 0);
    assertFinderAt(modules, 0, size - 7);
    assertFinderAt(modules, size - 7, 0);

    // Timing patterns between separators (indices 8..size-9)
    for (let i = 8; i < size - 8; i++) {
      assert.equal(modules[6][i], i % 2 === 0, `Horizontal timing mismatch at col ${i}`);
      assert.equal(modules[i][6], i % 2 === 0, `Vertical timing mismatch at row ${i}`);
    }

    // Dark module at (4*version + 9, 8)
    assert.equal(modules[4 * version + 9][8], true);
  });

  it('encodes valid BCH(15,5) Format Info and BCH(18,6) Version Info', () => {
    // Version 10+ to test both format info and version info
    const qrL = generateQrMatrix('X'.repeat(260), 'L');
    assert.ok(qrL.version >= 7);

    const fmt1 = readFormatBitsCopy1(qrL.modules);
    const fmt2 = readFormatBitsCopy2(qrL.modules);
    assert.equal(fmt1, fmt2, 'Both format info copies must be identical');
    assert.equal(bchFormatSyndrome(fmt1), 0, 'Format info must satisfy BCH(15,5)');
    const ecIndicator = ((fmt1 ^ 0x5412) >>> 13) & 0b11;
    assert.equal(ecIndicator, 0b01, 'ECC Level L indicator must be 01');

    const verTR = readVersionBitsTopRight(qrL.modules);
    const verBL = readVersionBitsBottomLeft(qrL.modules);
    assert.equal(verTR, verBL, 'Both version info copies must be identical');
    assert.equal(bchVersionSyndrome(verTR), 0, 'Version info must satisfy BCH(18,6)');
    assert.equal(verTR >>> 12, qrL.version, 'Version info upper 6 bits must equal version');
  });

  it('computes valid Reed-Solomon GF(256) remainders divisible by generator roots', () => {
    const data = new Uint8Array([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17]);
    const ecLen = 10;
    const rem = reedSolomonRemainder(data, ecLen);
    assert.equal(rem.length, ecLen);

    const codeword = new Uint8Array(data.length + rem.length);
    codeword.set(data, 0);
    codeword.set(rem, data.length);

    // Evaluate codeword polynomial at alpha^0 .. alpha^(ecLen-1); all must be 0 in GF(256)
    let root = 1;
    for (let i = 0; i < ecLen; i++) {
      let evalVal = 0;
      for (let j = 0; j < codeword.length; j++) {
        evalVal = gfMul(evalVal, root) ^ codeword[j];
      }
      assert.equal(evalVal, 0, `Codeword polynomial must vanish at alpha^${i}`);
      root = gfMul(root, 2);
    }
  });

  it('generates QR for realistic ~300-char compact pairing URL without error', () => {
    const url = buildPairingUrl(
      'https://cursorcast-demo.github.io/cursorcast/',
      'iotda',
      'K7gNU3sdo-OL0wNhqoVWhr3g6s1xYv72ol_pe_Unols',
      {
        endpoint: 'abc1234567.st1.iotda-device.cn-north-4.myhuaweicloud.com',
        deviceId: '66aa11bb22cc33dd44ee55ff_mobile_01',
        deviceSecret: 'MyVeryStrongDeviceSecret2026!@#',
      }
    );
    assert.ok(url.length >= 250 && url.length <= 360, `Unexpected pairing URL length: ${url.length}`);

    const qr = generateQrMatrix(url, 'M');
    assert.ok(qr.version >= 10 && qr.version <= 15);
    assert.equal(qr.size, qr.version * 4 + 17);
    assert.equal(bchFormatSyndrome(readFormatBitsCopy1(qr.modules)), 0);
    assert.equal(bchVersionSyndrome(readVersionBitsTopRight(qr.modules)), 0);
  });

  it('renders QR matrix onto canvas with quiet zone and black/white fillRect calls', () => {
    const rects: Array<{ fill: string; x: number; y: number; w: number; h: number }> = [];
    const mockCtx = {
      imageSmoothingEnabled: true,
      fillStyle: '',
      fillRect(x: number, y: number, w: number, h: number) {
        rects.push({ fill: this.fillStyle, x, y, w, h });
      },
    };
    const mockCanvas = {
      width: 0,
      height: 0,
      getContext(type: string) {
        return type === '2d' ? mockCtx : null;
      },
    } as unknown as HTMLCanvasElement;

    renderQrToCanvas(mockCanvas, 'HELLO', { ecLevel: 'M', quietZone: 4, pixelSize: 5 });
    // V1 (21) + 2*4 quiet zone = 29 modules * 5px = 145px
    assert.equal(mockCanvas.width, 145);
    assert.equal(mockCanvas.height, 145);
    assert.equal(mockCtx.imageSmoothingEnabled, false);
    assert.equal(rects[0].fill, '#ffffff');
    assert.equal(rects[0].w, 145);
    assert.ok(rects.length > 50);
    assert.equal(rects[1].fill, '#000000');
    assert.equal(rects[1].w, 5);
  });
});
