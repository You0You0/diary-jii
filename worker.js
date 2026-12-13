// ============================================================
// 日记姬 (Diary Jii) — 向后兼容入口
// 当 wrangler.toml 配置 main = "worker.js" 时使用此文件
// 如果需要使用模块版本，请将 main 改为 "src/index.js"
// ============================================================

// 此文件已弃用。所有代码已迁移到 src/ 目录下的模块。
// 请将 wrangler.toml 中的 `main` 从 `worker.js` 改为 `src/index.js`。

export { default } from './src/index.js';
