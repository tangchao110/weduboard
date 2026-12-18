import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { htmlFileBuild, readHtmlFileSettings } from './htmlFileBuild';

const rootPkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

// 开发时把 /api 代理到本地后端（默认 8787，可用 WEDUBOARD_API_PORT 覆盖）。
const apiPort = process.env.WEDUBOARD_API_PORT ?? '8787';

export default defineConfig(({ command, mode }) => {
  const singleFile = command === 'build' && mode === 'html-file';
  const settings = singleFile ? readHtmlFileSettings() : { apiUrl: '', trialCode: '', cacheNamespace: '', sourceUrl: '' };

  return {
    plugins: [react(), ...(singleFile ? [htmlFileBuild()] : [])],
    ...(singleFile ? { base: './', publicDir: false } : {}),
    define: {
      __APP_VERSION__: JSON.stringify(rootPkg.version),
      __WB_FILE_API_URL__: JSON.stringify(settings.apiUrl),
      __WB_FILE_TRIAL_CODE__: JSON.stringify(settings.trialCode),
      __WB_FILE_CACHE_NAMESPACE__: JSON.stringify(settings.cacheNamespace),
      __WB_FILE_SOURCE_URL__: JSON.stringify(settings.sourceUrl),
    },
    server: {
      host: '127.0.0.1',
      proxy: {
        '/api': { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false },
      },
    },
    build: {
      outDir: singleFile ? 'dist-html' : 'dist',
      sourcemap: false,
      chunkSizeWarningLimit: 1200,
      ...(singleFile ? {
        assetsInlineLimit: () => true,
        cssCodeSplit: false,
        modulePreload: false,
        rolldownOptions: { output: { codeSplitting: false } },
      } : {}),
    },
  };
});
