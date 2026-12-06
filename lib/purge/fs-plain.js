// dsh-purge 的 hostFs 在桌面上要处理 app.asar 侧提取（读写落到 resources/app 而非只读归档）。
// dsh-go 手机端是普通 node_modules 目录布局，没有 asar 层，node:fs 就是最终落点。
import fs from "node:fs";

export const hostFs = fs;
export const fsp = fs.promises;
export default fs;
