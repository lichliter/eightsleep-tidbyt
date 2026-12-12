import sharp from 'sharp';

const width = 64;
const height = 32;
const label = [140, 151, 160];
const air = [199, 197, 187];
const track = [44, 53, 65];
const colors = {
  cooling: [112, 201, 244], heating: [255, 166, 106], neutral: [175, 228, 206], off: [89, 108, 129],
};

// Native LED glyphs. Spaces separate the columns for each digit.
function digitGroup(rows) {
  const cells = rows.map(row => row.split(' '));
  return cells[0].map((_, i) => cells.map(row => row[i]));
}
const levelDigits = [
  // 0           1      2           3           4           5
  ...digitGroup([
    '..#######.. ...### ..#######.. .#######... ......###.. ##########.',
    '.#########. ..#### .#########. #########.. .....####.. ##########.',
    '########### .##### ########### ##########. .....####.. ##########.',
    '###.....### ###### ###.....### .......#### ....#####.. ###........',
    '###.....### ##.### ........### ........### ...######.. ###........',
    '###.....### ...### ........### ........### ...######.. ###........',
    '###.....### ...### .......#### .......###. ..###.###.. ########...',
    '###.....### ...### ......####. ...######.. .###..###.. #########..',
    '###.....### ...### .....####.. ...#####... .###..###.. ##########.',
    '###.....### ...### ....####... ...######.. ###...###.. .......####',
    '###.....### ...### ...####.... .......###. ########### ........###',
    '###.....### ...### ..####..... ........### ########### ........###',
    '###.....### ...### .####...... ........### ########### ........###',
    '###.....### ...### ####....... .......#### ......###.. .......####',
    '########### ...### ########### ##########. ......###.. ##########.',
    '.#########. ...### ########### #########.. ......###.. #########..',
    '..#######.. ...### ########### .#######... ......###.. .#######...',
  ]),
  // 6           7           8           9           ?
  ...digitGroup([
    '...#######. ########### ..#######.. ..#######.. ..#######..',
    '..########. ########### .#########. .#########. .#########.',
    '.#########. ########### ########### ########### ###########',
    '####....... .......#### ###.....### ###.....### ###.....###',
    '###........ .......###. ###.....### ###.....### ........###',
    '###........ ......####. ###.....### ###.....### ........###',
    '#########.. ......###.. .###...###. ###.....### .......####',
    '##########. .....####.. ..#######.. ###.....### ......####.',
    '########### .....###... ..#######.. ########### .....####..',
    '###.....### ....####... .#########. .########## ....####...',
    '###.....### ....###.... ###.....### ..######### ....###....',
    '###.....### ...####.... ###.....### ........### ....###....',
    '###.....### ...###..... ###.....### ........### ...........',
    '###.....### ..####..... ###.....### .......#### ...........',
    '########### ..###...... ########### .#########. ....###....',
    '.#########. ..###...... .#########. .########.. ....###....',
    '..#######.. ..###...... ..#######.. .#######... ....###....',
  ]),
];

const wordmark = [
  '###  #  .###  #..#  #####',
  '#..  #  #...  #..#  ..#..',
  '##.  #  #.##  ####  ..#..',
  '#..  #  #..#  #..#  ..#..',
  '###  #  .###  #..#  ..#..',
];
const smallDigits = digitGroup([
  // 0    1   2    3    4    5    6    7    8    9
  '.##. .#. ###. ###. #..# #### .### #### .##. .##.',
  '#..# ##. ...# ...# #..# #... #... ...# #..# #..#',
  '#..# .#. .##. .##. #### ###. ###. ..#. .##. .###',
  '#..# .#. #... ...# ...# ...# #..# .#.. #..# ...#',
  '.##. ### #### ###. ...# ###. .##. .#.. .##. ###.',
]);
const degree = ['.#.', '#.#', '.#.'];
const off = [
  '.###. ##### #####',
  '#...# #.... #....',
  '#...# #.... #....',
  '#...# ####. ####.',
  '#...# #.... #....',
  '#...# #.... #....',
  '.###. #.... #....',
];

function settingColor(side) {
  const target = side.targetRawLevel ?? side.targetStep;
  if (target == null) return label;
  return target > 0 ? colors.heating : target < 0 ? colors.cooling : colors.neutral;
}

export function framePixels(state) {
  if (state.power !== 'on') throw new Error('Pod is in standby. No frame to render.');
  const pixels = Buffer.alloc(width * height * 3);

  function rect(x, y, w, h, rgb) {
    if (x < 0 || y < 0 || x + w > width || y + h > height) throw new RangeError('Pixel outside frame');
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) pixels.set(rgb, ((y + dy) * width + x + dx) * 3);
    }
  }
  function bitmap(x, y, rows, color) {
    for (const [row, bits] of rows.entries()) {
      for (let col = 0; col < bits.length; col++) {
        if (bits[col] === '#') rect(x + col, y + row, 1, 1, color);
      }
    }
  }

  const split = state.layout === 'split';

  function gauge(center, step, color) {
    const pitch = split ? 1 : 2;
    for (let n = -10; n <= 10; n++) {
      if (n === 0) {
        rect(center, 26, 1, 5, label);
      } else {
        const filled = n < 0 ? step <= n : step >= n;
        rect(center + n * pitch, 27, 1, 3, filled ? color : track);
      }
    }
  }
  function setting(center, side) {
    const y = 8;
    if (!side.active) {
      bitmap(center - 8, 14, off, colors.off);
      return;
    }
    const step = side.targetStep;
    const color = settingColor(side);
    const cells = step == null ? [levelDigits[10]] : [...String(Math.abs(step))].map(n => levelDigits[n]);
    // The narrower sign keeps ±10 inside the 28 pixels available per side.
    const sign = !step ? 0 : cells.length === 2 ? 7 : 9;
    const gap = cells.length === 2 ? 2 : 3;
    const digitsWidth = cells.reduce((sum, rows) => sum + rows[0].length, 0) + (cells.length - 1) * gap;
    const w = digitsWidth + (sign ? sign + gap : 0);
    // The lighter sign puts the center of the lit pixels to the right of
    // the bounding box. These offsets keep this font balanced over zero.
    const offset = (step > 0 ? 2 : step < 0 ? 3 : 0) + (cells.length === 2 ? 1 : 0);
    const inset = split ? center - 14 : 1;
    let x = Math.max(inset, center - Math.ceil(w / 2) - offset);
    if (sign) {
      rect(x, y + 7, sign, 3, color);
      if (step > 0) rect(x + (sign - 3) / 2, y + (17 - sign) / 2, 3, sign, color);
      x += sign + gap;
    }
    for (const rows of cells) {
      bitmap(x, y, rows, color);
      x += rows[0].length + gap;
    }
    if (step != null) gauge(center, step, color);
  }

  const { left, right } = state;
  if (split) {
    setting(15, left);
    setting(49, right);
  } else {
    setting(32, left.targetStep == null && right.targetStep != null ? right : left);
  }

  bitmap(2, 1, wordmark, label);
  if (Number.isFinite(state.roomTempF)) {
    // Anchor the degree sign so the readout stays put as its width changes.
    bitmap(59, 1, degree, air);
    let x = 59;
    for (const ch of [...String(Math.round(state.roomTempF))].reverse()) {
      const rows = smallDigits[ch];
      x -= rows[0].length + 1;
      bitmap(x, 1, rows, air);
    }
  }
  return pixels;
}

function image(pixels) {
  return sharp(pixels, { raw: { width, height, channels: 3 } });
}

export function encodeWebp(pixels) {
  return image(pixels).webp({ lossless: true }).toBuffer();
}

export function renderFrame(state) {
  return encodeWebp(framePixels(state));
}

export function renderPreviewPng(state, scale = 10) {
  return image(framePixels(state)).resize(width * scale, height * scale, { kernel: 'nearest' }).png().toBuffer();
}
