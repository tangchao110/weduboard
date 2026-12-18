const fileApiOrigin = typeof __WB_FILE_API_URL__ === 'string' ? __WB_FILE_API_URL__ : '';

export const isHtmlPreview = Boolean(fileApiOrigin);
export const htmlPreviewCode = isHtmlPreview && typeof __WB_FILE_TRIAL_CODE__ === 'string'
  ? __WB_FILE_TRIAL_CODE__
  : '';
export const htmlPreviewCacheNamespace = typeof __WB_FILE_CACHE_NAMESPACE__ === 'string'
  ? __WB_FILE_CACHE_NAMESPACE__
  : '';

/** The regular web and desktop builds still use their original same-origin API. */
export function apiFetch(path: string, options?: RequestInit): Promise<Response> {
  if (!isHtmlPreview) return fetch(path, options);

  const url = new URL(path, fileApiOrigin);
  if (url.origin !== fileApiOrigin || !url.pathname.startsWith('/api/')) {
    return Promise.reject(new Error('无效的试用服务地址。'));
  }

  const headers = new Headers(options?.headers);
  headers.set('X-Access-Code', htmlPreviewCode);
  return fetch(url, { ...options, headers, credentials: 'omit', redirect: 'error' });
}
