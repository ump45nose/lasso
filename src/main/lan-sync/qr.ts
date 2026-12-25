// Byte mode, QR version 4-L. One block (80 data + 20 Reed–Solomon codewords)
// fits the complete IPv4 URL, including a five-digit port and 128-bit token.
function multiply(a: number, b: number) {
  let result = 0;
  while (b) {
    if (b & 1) result ^= a;
    b >>= 1;
    a = (a << 1) ^ (a & 128 ? 0x11d : 0);
  }
  return result;
}
function codewords(value: string) {
  const bytes = Buffer.from(value);
  if (bytes.length > 78) throw Error('手机链接过长');
  const bits =
    '0100' +
    bytes.length.toString(2).padStart(8, '0') +
    [...bytes].map((n) => n.toString(2).padStart(8, '0')).join('') +
    '0000';
  const data = bits.match(/.{8}/g)!.map((b) => parseInt(b, 2));
  for (let i = 0; data.length < 80; i++) data.push(i % 2 ? 0x11 : 0xec);
  let generator = [1];
  for (let i = 0, root = 1; i < 20; i++, root = multiply(root, 2)) {
    const next = [...generator, 0];
    generator.forEach((v, j) => (next[j + 1] ^= multiply(v, root)));
    generator = next;
  }
  const work = [...data, ...Array(20).fill(0)];
  for (let i = 0; i < 80; i++) {
    const factor = work[i];
    generator.forEach((v, j) => (work[i + j] ^= multiply(v, factor)));
  }
  return [...data, ...work.slice(80)];
}

export function qrSvg(value: string) {
  const n = 33,
    cells = Array.from({ length: n }, () => Array<number>(n).fill(-1));
  const put = (x: number, y: number, dark: boolean) => {
    if (x >= 0 && y >= 0 && x < n && y < n) cells[y][x] = Number(dark);
  };
  for (let i = 0; i < n; i++) {
    put(6, i, i % 2 === 0);
    put(i, 6, i % 2 === 0);
  }
  for (const [x, y] of [
    [3, 3],
    [29, 3],
    [3, 29],
    [26, 26]
  ]) {
    const alignment = x === 26,
      size = alignment ? 2 : 4;
    for (let a = -size; a <= size; a++)
      for (let b = -size; b <= size; b++) {
        const d = Math.max(Math.abs(a), Math.abs(b));
        put(x + a, y + b, alignment ? d !== 1 : d !== 4 && d !== 2);
      }
  }
  // Format bits for correction L and mask 0, including the fixed dark module.
  for (let i = 0; i < 15; i++) {
    const bit = !!(0x77c4 & (1 << i));
    if (i < 8) put(8, i < 6 ? i : i + 1, bit);
    else put(i === 8 ? 7 : 14 - i, 8, bit);
    if (i < 8) put(n - 1 - i, 8, bit);
    else put(8, n - 15 + i, bit);
  }
  put(8, n - 8, true);
  const words = codewords(value);
  let index = 0,
    up = true;
  for (let right = n - 1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let i = 0; i < n; i++)
      for (let j = 0; j < 2; j++) {
        const x = right - j,
          y = up ? n - 1 - i : i;
        if (cells[y][x] !== -1) continue;
        const bit = (words[index >> 3] >> (7 - (index % 8))) & 1;
        put(x, y, !!bit !== ((x + y) % 2 === 0));
        index++;
      }
    up = !up;
  }
  let path = '';
  cells.forEach((row, y) =>
    row.forEach((dark, x) => {
      if (dark) path += 'M' + (x + 4) + ' ' + (y + 4) + 'h1v1h-1z';
    })
  );
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 41 41" shape-rendering="crispEdges"><path fill="white" d="M0 0h41v41H0z"/><path d="' +
    path +
    '"/></svg>'
  );
}
