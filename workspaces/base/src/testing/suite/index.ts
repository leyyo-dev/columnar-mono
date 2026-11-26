// The shared tests (they need Vitest); `@leyyo/columnar/testing` loads without it, so a script or
// an example can take its memory drivers and helpers next to those of other packages.
export { columnarSuite, type ColumnarSuiteDialect, type ColumnarSuiteTarget } from './suite.ts';
