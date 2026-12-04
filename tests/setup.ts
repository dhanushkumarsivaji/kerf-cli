import { loadPricingTable, setUnknownModelHandler } from "../src/pricing/registry.js";

// Tests must never read the developer's ~/.kerf/pricing.json or pricing-cache.json, and unknown-model
// warnings would only add noise to test output.
loadPricingTable({ overridePath: null, cachePath: null });
setUnknownModelHandler(() => {});

// kerf guard writes a GitHub Actions job summary when this is set; tests must never touch the real one.
delete process.env.GITHUB_STEP_SUMMARY;
