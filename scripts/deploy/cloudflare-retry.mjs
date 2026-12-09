export const WORKER_VERSION = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const transientStatus = status => status === 429 || (status >= 500 && status <= 599);
export const transientFailure = text => /(?:\b(?:429|5[0-9]{2})\b|fetch failed|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|no healthy upstream|upstream connect error|network connection lost)/i.test(text);

export async function retryCloudflare(operation, {
  attempts = 4,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  beforeAttempt = async () => {},
  onRetry = () => {},
} = {}) {
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 4) throw Error('Invalid Cloudflare retry count.');
  for (let attempt = 0; attempt < attempts; attempt++) {
    await beforeAttempt(attempt);
    let response;
    try {
      response = await operation();
    } catch (error) {
      if (attempt === attempts - 1 || !(error instanceof TypeError || error?.name === 'TimeoutError' ||
          transientFailure(String(error?.message)))) throw error;
    }
    if (response && (!transientStatus(response.status) || attempt === attempts - 1)) return response;
    const retryAfter = response?.headers?.get('retry-after');
    const fallback = 2000 * 2 ** attempt;
    const delay = retryAfter === null || retryAfter === undefined ? fallback :
      Number.isFinite(Number(retryAfter)) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
    await response?.body?.cancel();
    onRetry(attempt + 1);
    await sleep(Math.max(0, Math.min(30_000, Number.isFinite(delay) ? delay : fallback)));
  }
  throw Error('Cloudflare did not return a result.');
}
