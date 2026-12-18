import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';

export function readHtmlFileSettings() {
  const value = process.env.WEDUBOARD_HTML_API_URL?.trim();
  if (!value || !URL.canParse(value)) {
    throw new Error('构建单文件试用版时须设置 WEDUBOARD_HTML_API_URL。');
  }
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const httpLoopback = url.protocol === 'http:' && loopback;
  if ((url.protocol !== 'https:' && !httpLoopback) || url.pathname !== '/' ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('WEDUBOARD_HTML_API_URL 须为 HTTPS 源地址或本机回环的 HTTP 源地址。');
  }
  const trialCode = process.env.WEDUBOARD_HTML_TRIAL_CODE?.trim();
  if (!trialCode || !/^[A-Za-z0-9_-]{16,}$/.test(trialCode)) {
    throw new Error('WEDUBOARD_HTML_TRIAL_CODE 须使用至少 16 位的随机字母、数字、下划线或连字符。');
  }
  const sourceLink = process.env.WEDUBOARD_HTML_SOURCE_URL?.trim();
  const sourceUrl = sourceLink && URL.canParse(sourceLink) ? new URL(sourceLink) : undefined;
  if (sourceLink && (!sourceUrl || sourceUrl.protocol !== 'https:' || sourceUrl.username || sourceUrl.password || /[?#]/.test(sourceLink))) {
    throw new Error('WEDUBOARD_HTML_SOURCE_URL 须为不带账号、密码、查询参数或片段的 HTTPS 网址。');
  }
  const cacheNamespace = createHash('sha256').update(`${url.origin}\n${trialCode}`).digest('hex').slice(0, 24);
  return { apiUrl: url.origin, trialCode, cacheNamespace, sourceUrl: sourceUrl?.href ?? '' };
}

const icons: Record<string, string> = {
  '/favicon.svg': 'image/svg+xml',
  '/icon-512.png': 'image/png',
  '/apple-touch-icon.png': 'image/png',
};

function escapeText(source: string): string {
  return source.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function htmlFileBuild(): Plugin {
  return {
    name: 'weduboard:html-file-build',
    enforce: 'post',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        const license = readFileSync(new URL('../LICENSE', import.meta.url), 'utf8');
        return html
          .replace(/href="(\/favicon\.svg|\/icon-512\.png|\/apple-touch-icon\.png)"/g, (_tag, path: string) => {
            const contents = readFileSync(new URL(`./public${path}`, import.meta.url));
            return `href="data:${icons[path]};base64,${contents.toString('base64')}"`;
          })
          .replace('<title>WeduBoard 教师白板</title>', '<title>WeduBoard 教师白板 · 单文件试用</title>')
          .replace('</body>', () => `<template id="weduboard-license"><pre>${escapeText(license)}</pre></template>\n  </body>`);
      },
    },
    generateBundle: {
      order: 'post',
      handler(_output, bundle) {
        const html = bundle['index.html'];
        if (!html || html.type !== 'asset') this.error('单文件构建缺少 index.html。');
        const source = Buffer.from(html.source).toString('utf8');
        const inlined = new Set<string>();
        const output = source.replace(
          /<script\b[^>]*\bsrc="\.\/([^"\s]+)"[^>]*>\s*<\/script>|<link\b[^>]*\brel="stylesheet"[^>]*\bhref="\.\/([^"\s]+)"[^>]*>/g,
          (_tag, scriptPath: string | undefined, cssPath: string | undefined) => {
            const file = scriptPath ?? cssPath!;
            const asset = bundle[file];
            // Rolldown lists inlined dynamic imports as references to this entry itself.
            const dependencies = asset?.type === 'chunk'
              ? [...asset.imports, ...asset.dynamicImports].filter((dependency) => dependency !== file)
              : [];
            if (scriptPath && asset?.type === 'chunk' && asset.isEntry &&
                dependencies.length === 0) {
              inlined.add(file);
              return `<script type="module">${asset.code.replace(/<\/script/gi, (match) => `<\\/${match.slice(2)}`)}</script>`;
            }
            if (cssPath && asset?.type === 'asset') {
              inlined.add(file);
              const css = Buffer.from(asset.source).toString('utf8');
              return `<style>${css.replace(/<\/style/gi, (match) => `<\\/${match.slice(2)}`)}</style>`;
            }
            this.error(`单文件构建无法内联 ${file}（${asset?.type ?? '未找到'}，依赖 ${dependencies.join('、') || '无'}）。`);
          },
        );
        const extraFiles = Object.keys(bundle).filter((file) => file !== 'index.html' && !inlined.has(file));
        if (inlined.size !== 2 || extraFiles.length > 0) {
          this.error(`单文件构建应只有一份内联脚本和样式，剩余文件：${extraFiles.join('、') || '无'}。`);
        }
        for (const file of inlined) delete bundle[file];
        html.source = output;
      },
    },
  };
}
