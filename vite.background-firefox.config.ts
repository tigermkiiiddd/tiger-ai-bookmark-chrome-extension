import { defineConfig } from 'vite'
import { resolve } from 'path'

/**
 * Firefox 版 background 单独构建。
 *
 * Firefox MV3 的 background 是 event page（background.scripts），不支持 ES module，
 * 必须输出无 import 的单文件；主构建（vite.config.ts）为 Chrome 产出 ESM background
 * 并按 manualChunks 拆共享 chunk，无法复用，故用独立配置打 IIFE。
 *
 * 产物只包含 background.js，输出到 dist-firefox/（该目录其余文件由 copy:firefox 从 dist/ 复制）。
 */
export default defineConfig({
  base: './',
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  build: {
    outDir: 'dist-firefox',
    emptyOutDir: false,
    modulePreload: false,
    target: 'es2020',
    minify: 'esbuild',
    rollupOptions: {
      input: {
        background: resolve(__dirname, 'src/background.ts'),
      },
      output: {
        format: 'iife',
        entryFileNames: 'background.js',
      },
    },
  },
})
