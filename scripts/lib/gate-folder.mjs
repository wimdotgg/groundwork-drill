import { existsSync } from 'node:fs';

const GATE_FOLDER = new URL('../gate/', import.meta.url);
const MISSING = 'scripts/gate/ is missing: an old scripts/kit-update.mjs ran the last update. Revert that update, copy scripts/kit-update.mjs from the new tag, commit it, then run the update again';

/**
 * Ends the script with one line in a project whose updater did not know scripts/gate/ (up to v0.11.1). A static import
 * would fail before any code runs, so call this first and load Gate with `await import()`.
 */
export function requireGateFolder() {
  if (existsSync(GATE_FOLDER)) return;
  console.error(MISSING);
  process.exit(1);
}
