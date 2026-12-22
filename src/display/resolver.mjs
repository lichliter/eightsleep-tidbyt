export function resolveDisplayState({ left, right, roomTempF = null }) {
  if (typeof left?.active !== 'boolean' || typeof right?.active !== 'boolean') {
    throw new Error('Missing Pod side power');
  }
  if (!left.active && !right.active) return { power: 'standby' };
  const haveDegrees = left.targetTempF != null && right.targetTempF != null;
  const haveSteps = left.targetStep != null && right.targetStep != null;
  const sameDegrees = haveDegrees && Math.round(left.targetTempF) === Math.round(right.targetTempF);
  const sameSteps = haveSteps && left.targetStep === right.targetStep;
  const differentSign = left.targetRawLevel != null && right.targetRawLevel != null
    && Math.sign(left.targetRawLevel) !== Math.sign(right.targetRawLevel);
  // Each displayed step spans several °F, so degrees only decide when a step is missing.
  const unified = left.active && right.active && !differentSign && (haveSteps ? sameSteps : sameDegrees);
  return { power: 'on', layout: unified ? 'unified' : 'split', left, right, roomTempF };
}
