// Offline manifest validation with @forge/manifest (runs FullValidationProcessor,
// ProductTriggerValidationProcessor and AgentProductContextValidationProcessor — the same
// schema + business + scope validators `forge lint` executes, without needing a cloud login).
const path = require('path');

function loadValidator() {
  const candidates = [
    process.env.FORGE_MANIFEST_PKG,
    '@forge/manifest',
  ].filter(Boolean);
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch {
      // Try next candidate.
    }
  }
  throw new Error('Could not resolve @forge/manifest; run `npm install` inside code/.');
}

const manifestPkg = loadValidator();
const {
  validate,
  ProductTriggerValidationProcessor,
  AgentProductContextValidationProcessor,
} = manifestPkg;

(async () => {
  const manifestPath = path.resolve(__dirname, '..', 'manifest.yml');
  const checks = [
    ['FullValidationProcessor', await validate(false, manifestPath)],
  ];
  if (typeof ProductTriggerValidationProcessor === 'function') {
    checks.push(['ProductTriggerValidationProcessor', await new ProductTriggerValidationProcessor().process(manifestPath)]);
  }
  if (typeof AgentProductContextValidationProcessor === 'function') {
    checks.push(['AgentProductContextValidationProcessor', await new AgentProductContextValidationProcessor().process(manifestPath)]);
  }

  let totalErrs = 0;
  for (const [name, res] of checks) {
    const errs = res?.errors || [];
    for (const e of errs) {
      totalErrs++;
      console.log(`[${name}] ${e.level || 'error'}: ${e.message}${e.reference ? ' [' + e.reference + ']' : ''}${e.line ? ' line ' + e.line : ''}`);
    }
    if (!res?.success && !errs.length) {
      totalErrs++;
      console.log(`[${name}] error: validation failed without error details`);
    }
  }
  const ok = checks.every(([, r]) => r?.success) && totalErrs === 0;
  console.log(ok ? `MANIFEST VALID (${checks.length} processors)` : `MANIFEST INVALID (${totalErrs} issues)`);
  process.exit(ok ? 0 : 1);
})();
