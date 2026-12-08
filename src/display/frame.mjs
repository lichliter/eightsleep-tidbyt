import sharp from 'sharp';

const width = 64;
const height = 32;
const bg = [6, 10, 16];
const label = [135, 159, 178];
const white = [228, 239, 242];
const divider = [36, 49, 65];
const colors = {
  cooling: [88, 207, 251], heating: [255, 161, 77], neutral: [175, 228, 206], off: [89, 108, 129],
};
const words = { cooling: 'COOL', heating: 'HEAT', neutral: 'HOLD' };
const glyphs = {
  A: '25755', C: '34443', E: '74647', F: '74644', H: '55755', L: '44447',
  O: '75557', R: '65655', S: '74217', T: '72222', D: '65556',
  0: '75557', 1: '26227', 2: '71747', 3: '71717', 4: '55711', 5: '74717',
  6: '74757', 7: '71122', 8: '75757', 9: '75717',
  '-': '00700', '+': '02720', '°': '25200', '?': '71202', ' ': '00000',
};
function textWidth(text, scale = 1) { return (text.length * 4 - 1) * scale; }
function degrees(f) { return f == null ? '?' : Math.round(f) + '°'; }
function level(side) {
  const step = side.targetStep;
  return step == null ? '?' : (step > 0 ? '+' : '') + step;
}

export function framePixels(state) {
  if (state.power !== 'on') throw new Error('Pod is in standby. No frame to render.');
  const pixels = Buffer.alloc(width * height * 3, Buffer.from(bg));

  function rect(x, y, w, h, rgb) {
    if (x < 0 || y < 0 || x + w > width || y + h > height) throw new RangeError('Pixel outside frame');
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) pixels.set(rgb, ((y + dy) * width + x + dx) * 3);
    }
  }
  function text(x, y, str, color, scale = 1) {
    for (const ch of str) {
      const rows = glyphs[ch];
      for (let row = 0; row < 5; row++) {
        for (let col = 0; col < 3; col++) {
          if (Number(rows[row]) & (4 >> col)) rect(x + col * scale, y + row * scale, scale, scale, color);
        }
      }
      x += 4 * scale;
    }
  }
  function reading(x, rightEdge, y, name, value, color) {
    text(x, y, name, label);
    const str = degrees(value);
    text(rightEdge - textWidth(str), y, str, color);
  }
  function panel(x, name, side) {
    const color = colors[side.mode];
    text(x, 1, name, label);
    rect(x + 6, 3, 22, 1, divider);
    rect(x + 6, 3, side.active ? 9 : 3, 1, color);
    const str = side.active ? level(side) : 'OFF';
    text(x + Math.floor((28 - textWidth(str, 2)) / 2), side.active ? 8 : 12, str, color, 2);
    if (side.active) {
      reading(x, x + 28, 20, 'AT', side.currentTempF, white);
      reading(x, x + 28, 26, 'SET', side.targetTempF, color);
    }
  }

  const { left, right } = state;
  if (state.layout === 'split') {
    rect(31, 1, 1, 30, divider);
    panel(1, 'L', left);
    panel(34, 'R', right);
  } else {
    const mixed = left.mode !== right.mode;
    const target = left.targetRawLevel ?? right.targetRawLevel ?? left.targetStep ?? right.targetStep;
    const targetColor = target > 0 ? colors.heating : target < 0 ? colors.cooling : colors.neutral;
    const color = mixed ? targetColor : colors[left.mode];
    function badge(x, str, ink) {
      const padding = mixed ? 1 : 2;
      const w = textWidth(str) + 2 * padding;
      rect(x, 1, w, 7, ink.map(channel => Math.round(channel * 0.21)));
      text(x + padding, 2, str, ink);
      return x + w + 1;
    }
    if (mixed) {
      const next = badge(1, 'L ' + words[left.mode], colors[left.mode]);
      badge(next, 'R ' + words[right.mode], colors[right.mode]);
    } else {
      badge(1, words[left.mode], color);
    }
    text(56, 2, '°F', label);
    const str = level(left.targetStep == null && right.targetStep != null ? right : left);
    text(1 + Math.floor((33 - textWidth(str, 3)) / 2), 12, str, color, 3);
    const sameCurrent = degrees(left.currentTempF) === degrees(right.currentTempF)
      || (left.currentTempF != null && right.currentTempF != null
        && Math.abs(left.currentTempF - right.currentTempF) < 1);
    if (sameCurrent) {
      const current = left.currentTempF != null && right.currentTempF != null
        ? (left.currentTempF + right.currentTempF) / 2
        : left.currentTempF ?? right.currentTempF;
      reading(35, 63, 13, 'AT', current, white);
    } else {
      reading(35, 63, 11, 'L', left.currentTempF, colors[left.mode]);
      reading(35, 63, 18, 'R', right.currentTempF, colors[right.mode]);
    }
    reading(35, 63, sameCurrent ? 23 : 25, 'SET', left.targetTempF ?? right.targetTempF, color);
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
