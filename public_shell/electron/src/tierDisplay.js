const TIER_DISPLAY = {
  unified:    'Unified Suite',
  standalone: 'Unified Suite',
  silver:     'Unified Suite',
  gold:       'Unified Suite',
  diamond:    'Unified Suite',
};

/** Converts any legacy or current tier slug to the canonical Unified Suite display name. */
function toDisplayTier(tier) {
  if (!tier) return 'Unified Suite';
  return TIER_DISPLAY[String(tier).toLowerCase()] ?? 'Unified Suite';
}

module.exports = { toDisplayTier };
