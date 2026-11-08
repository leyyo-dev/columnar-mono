import { HookSet, type SourceHook } from '@leyyo/core';

/**
 * The hook of the columnar connections (`docs/hooks.md` of leyyo/common-mono): `opened` when a
 * connection opens, `closed` when it closes. Attached with `columnars.hook(...)`.
 */
export type ColumnarHook = SourceHook;

/** The hooks attached with `columnars.hook(...)`; the base sends them its events. */
export const columnarHooks = new HookSet<ColumnarHook>('columnar', '@leyyo/columnar');
