import { normalizeSide } from '../sources/temperature.mjs';
import { resolveDisplayState } from './resolver.mjs';

function side(target, nowF, setF) {
  return normalizeSide({}, 'left', { currentState: { type: 'smart' }, currentLevel: target,
    currentTempF: nowF, targetTempF: setF });
}
const cool = side(-40, 77, 72);
const heat = side(30, 85, 90);
const off = normalizeSide({}, 'right', { currentState: { type: 'off' } });
const scenarios = new Map([
  ['unified-cool', [cool, cool]],
  ['unified-heat', [heat, { ...heat, currentTempF: 84 }]],
  ['split-diff', [side(-100, 68, 55), side(100, 95, 110)]],
  ['split-one-off', [cool, off]],
]);

export function mockState(name) {
  const sides = scenarios.get(name);
  if (!sides) throw new Error('Choose a mock scenario from ' + [...scenarios.keys()].join(', '));
  return resolveDisplayState({ left: sides[0], right: sides[1] });
}
