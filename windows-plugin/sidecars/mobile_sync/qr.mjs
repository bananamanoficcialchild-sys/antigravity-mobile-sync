/**
 * Pure-JS ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level M, Versions 1..14).
 * Zero external dependencies. Produces scannable SVG and module matrices.
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, eccCount) {
  const gen = rsGeneratorPoly(eccCount);
  const res = new Uint8Array(data.length + eccCount);
  res.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const factor = res[i];
    if (factor !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], factor);
      }
    }
  }
  return res.slice(data.length);
}

// Level M (ECL=00 -> format bits 0) block specs: [version, totalDataCodewords, eccPerBlock, [[count, dataCw]...]]
const VERSION_SPECS_M = [
  null,
  [16, 10, [[1, 16]]],
  [28, 16, [[1, 28]]],
  [44, 26, [[1, 44]]],
  [64, 18, [[2, 32]]],
  [86, 24, [[2, 43]]],
  [108, 16, [[4, 27]]],
  [124, 18, [[4, 31]]],
  [154, 22, [[2, 38], [2, 39]]],
  [182, 22, [[3, 36], [2, 37]]],
  [216, 26, [[4, 43], [1, 44]]],
  [254, 30, [[1, 50], [4, 51]]],
  [290, 22, [[6, 36], [2, 37]]],
  [334, 22, [[8, 37], [1, 38]]],
  [365, 24, [[4, 40], [5, 41]]],
];

const ALIGNMENT_POSITIONS = [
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
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
];

function selectVersion(byteLength) {
  for (let v = 1; v < VERSION_SPECS_M.length; v++) {
    const [totalData] = VERSION_SPECS_M[v];
    const ccBits = v <= 9 ? 8 : 16;
    const totalBits = 4 + ccBits + byteLength * 8;
    if (totalBits <= totalData * 8) return v;
  }
  throw new Error(`Payload too large for QR v1-14: ${byteLength} bytes`);
}

function encodeDataBits(bytes, version) {
  const [totalDataCw, eccPerBlock, blockGroups] = VERSION_SPECS_M[version];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };

  // Byte mode indicator = 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const maxBits = totalDataCw * 8;
  const terminator = Math.min(4, maxBits - bits.length);
  pushBits(0, terminator);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
    codewords.push(val);
  }
  const padBytes = [0xec, 0x11];
  let pIdx = 0;
  while (codewords.length < totalDataCw) {
    codewords.push(padBytes[pIdx % 2]);
    pIdx++;
  }

  // Split into blocks + compute RS ECC
  const dataBlocks = [];
  const eccBlocks = [];
  let cursor = 0;
  for (const [count, dcw] of blockGroups) {
    for (let i = 0; i < count; i++) {
      const blk = Uint8Array.from(codewords.slice(cursor, cursor + dcw));
      cursor += dcw;
      dataBlocks.push(blk);
      eccBlocks.push(rsComputeEcc(blk, eccPerBlock));
    }
  }

  const finalBytes = [];
  const maxDcw = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDcw; i++) {
    for (const blk of dataBlocks) if (i < blk.length) finalBytes.push(blk[i]);
  }
  for (let i = 0; i < eccPerBlock; i++) {
    for (const ecc of eccBlocks) finalBytes.push(ecc[i]);
  }
  return finalBytes;
}

function buildMatrixSkeleton(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const isFn = Array.from({ length: size }, () => new Uint8Array(size));

  const setFn = (r, c, val) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      modules[r][c] = val ? 1 : 0;
      isFn[r][c] = 1;
    }
  };

  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dark =
          dr >= 0 &&
          dr <= 6 &&
          dc >= 0 &&
          dc <= 6 &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFn(r, c, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  const pos = ALIGNMENT_POSITIONS[version];
  for (const r of pos) {
    for (const c of pos) {
      if (isFn[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFn(r + dr, c + dc, dark);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const bit = i % 2 === 0 ? 1 : 0;
    if (!isFn[6][i]) setFn(6, i, bit);
    if (!isFn[i][6]) setFn(i, 6, bit);
  }

  // Reserve format info cells (do NOT include dark module at size - 8, col 8)
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      setFn(8, i, 0);
      setFn(i, 8, 0);
    }
  }
  for (let i = 0; i < 7; i++) {
    setFn(size - 1 - i, 8, 0);
  }
  for (let i = 0; i < 8; i++) {
    setFn(8, size - 1 - i, 0);
  }

  // Dark module (always 1 at (4 * version + 9, 8) == (size - 8, 8))
  setFn(4 * version + 9, 8, 1);

  // Reserve + write version info for V >= 7
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
    const vBits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >> i) & 1;
      const a = Math.floor(i / 3);
      const b = (i % 3) + size - 11;
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  return { size, modules, isFn };
}

function placeDataAndMask(skeleton, finalBytes, maskId) {
  const { size, modules, isFn } = skeleton;
  const grid = modules.map((row) => Int8Array.from(row));

  const bitStream = [];
  for (const b of finalBytes) {
    for (let i = 7; i >= 0; i--) bitStream.push((b >> i) & 1);
  }

  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFn[r][c]) {
          const raw = bitIdx < bitStream.length ? bitStream[bitIdx++] : 0;
          const invert = maskCond(maskId, r, c) ? 1 : 0;
          grid[r][c] = raw ^ invert;
        }
      }
    }
    upward = !upward;
  }

  // Format info: ECL M = 00 -> data = (0b00 << 3) | maskId
  const fmtData = maskId & 0x7;
  let rem = fmtData;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  const fmtBits = ((fmtData << 10) | rem) ^ 0x5412;

  // Top-left format copy: MSB (bit 14) at (8,0) .. LSB (bit 0) at (0,8)
  for (let i = 0; i <= 5; i++) grid[8][i] = (fmtBits >> (14 - i)) & 1;
  grid[8][7] = (fmtBits >> 8) & 1;
  grid[8][8] = (fmtBits >> 7) & 1;
  grid[7][8] = (fmtBits >> 6) & 1;
  for (let i = 0; i <= 5; i++) grid[i][8] = (fmtBits >> i) & 1;

  // Bottom-left (bits 14..8) + dark module + Top-right (bits 7..0)
  for (let i = 0; i < 7; i++) grid[size - 1 - i][8] = (fmtBits >> (14 - i)) & 1;
  grid[size - 8][8] = 1;
  for (let i = 0; i < 8; i++) grid[8][size - 8 + i] = (fmtBits >> (7 - i)) & 1;

  return grid;
}

function maskCond(maskId, r, c) {
  switch (maskId) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function penaltyScore(grid) {
  const n = grid.length;
  let score = 0;
  // Rule 1: adjacent runs >= 5
  for (let r = 0; r < n; r++) {
    let runColor = grid[r][0], runLen = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r][c] === runColor) runLen++;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = grid[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < n; c++) {
    let runColor = grid[0][c], runLen = 1;
    for (let r = 1; r < n; r++) {
      if (grid[r][c] === runColor) runLen++;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = grid[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3;
    }
  }
  // Rule 4: dark ratio
  let dark = 0;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) dark += grid[r][c];
  const pct = (dark * 100) / (n * n);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

export function generateQrMatrix(text) {
  const bytes = Buffer.from(text, "utf8");
  const version = selectVersion(bytes.length);
  const finalBytes = encodeDataBits(bytes, version);
  const skeleton = buildMatrixSkeleton(version);

  let bestMask = 0;
  let bestGrid = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const candidate = placeDataAndMask(skeleton, finalBytes, m);
    const sc = penaltyScore(candidate);
    if (sc < bestScore) {
      bestScore = sc;
      bestGrid = candidate;
      bestMask = m;
    }
  }
  return { version, size: skeleton.size, mask: bestMask, grid: bestGrid };
}

export function generateQrSvg(text, options = {}) {
  const { margin = 4, darkColor = "#111315", lightColor = "#FFFFFF" } = options;
  const { size, grid } = generateQrMatrix(text);
  const total = size + margin * 2;
  const paths = [];
  for (let r = 0; r < size; r++) {
    let runStart = -1;
    for (let c = 0; c <= size; c++) {
      const bit = c < size ? grid[r][c] : 0;
      if (bit === 1 && runStart === -1) {
        runStart = c;
      } else if (bit === 0 && runStart !== -1) {
        const w = c - runStart;
        paths.push(`M${runStart + margin},${r + margin}h${w}v1h-${w}z`);
        runStart = -1;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="${lightColor}" rx="4"/><path d="${paths.join("")}" fill="${darkColor}"/></svg>`;
}
