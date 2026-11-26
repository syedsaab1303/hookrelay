// Placeholder for standard scripts whose milestone is not built yet (BUILD_SPEC section 12).
// Exits non-zero so nobody mistakes "not built" for "passed".
const [script, milestone] = process.argv.slice(2);
console.error(`"pnpm ${script}" is not implemented yet. It arrives in milestone ${milestone}.`);
process.exit(1);
