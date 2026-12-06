// 兼容层。1.1.0 时这里放的是自备的 7 条闸门补丁（#9 #10 #13 #14 #15 #16 #17）。
//
// 1.2.0 起补丁表整体 vendor 自 dsh-purge（lib/purge/patches/*.mjs），共 88 条，
// 锚点/替换/marker 与 dsh-purge 逐字一致。这个文件只做转发，不再持有任何补丁内容，
// 以免修一处漏一处。
export { ALL_PATCHES, ALL_PATCHES as ENGINE_PATCHES } from './purge/patches/index.mjs'

import { ALL_PATCHES } from './purge/patches/index.mjs'

export const ENGINE_PATCH_NAMES = ALL_PATCHES.map((p) => p.name)
export const ENGINE_PATCH_TOTAL = ALL_PATCHES.length
