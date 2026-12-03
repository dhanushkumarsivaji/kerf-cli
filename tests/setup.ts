import { loadPricingTable, setUnknownModelHandler } from "../src/pricing/registry.js";

// Tests must never read the developer's ~/.kerf/pricing.json, and unknown-model
// warnings would only add noise to test output.
loadPricingTable({ overridePath: null });
setUnknownModelHandler(() => {});
