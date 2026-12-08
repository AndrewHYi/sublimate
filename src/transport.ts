// Error messages omit presigned URLs, whose query strings grant access to S3.
export class RequestFailure extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly expired = false,
  ) {
    super(message);
  }
}

function failedResponse(xhr: XMLHttpRequest, method: string) {
  const status = xhr.status;
  const expired = method === 'PUT' && (status === 400 || status === 403) &&
    (/<Code>(?:ExpiredToken|RequestExpired)<\/Code>/.test(xhr.responseText) ||
      (/<Code>AccessDenied<\/Code>/.test(xhr.responseText) &&
       /<Message>Request has expired<\/Message>/i.test(xhr.responseText)));
  return new RequestFailure(`${method} failed with HTTP ${status}`,
    expired || status === 408 || status === 429 || status >= 500, expired);
}

export async function request(
  method: 'POST' | 'PUT',
  url: string,
  body: string | Blob,
  signal: AbortSignal,
  part?: { progress: (loaded: number) => void; checksumSHA256?: string },
): Promise<XMLHttpRequest> {
  signal.throwIfAborted();
  const xhr = new XMLHttpRequest();
  xhr.open(method, url);
  xhr.timeout = method === 'POST' ? 30_000 : 30 * 60_000;
  if (method === 'POST') xhr.setRequestHeader('Content-Type', 'application/json');
  if (part) {
    if (part.checksumSHA256) xhr.setRequestHeader('x-amz-checksum-sha256', part.checksumSHA256);
    xhr.upload.onprogress = (event) => part.progress(event.loaded);
  }

  const abort = () => xhr.abort();
  signal.addEventListener('abort', abort);
  try {
    return await new Promise<XMLHttpRequest>((resolve, reject) => {
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve(xhr);
        else reject(failedResponse(xhr, method));
      };
      xhr.onabort = () => reject(signal.reason);
      xhr.onerror = () => reject(new RequestFailure(`${method} network error`, true));
      xhr.ontimeout = () => reject(new RequestFailure(`${method} timed out`, true));
      xhr.send(body);
    });
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function delay(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  let abort!: () => void;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      abort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort);
    });
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export async function retry<T>(
  operation: (expired: boolean) => Promise<T>,
  signal: AbortSignal,
  warn?: (message: string) => void,
): Promise<T> {
  let expired = false;
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await operation(expired);
    } catch (error) {
      if (!(error instanceof RequestFailure) || !error.retryable || attempt === 3) throw error;
      expired = error.expired;
      warn?.(`${error.message}. Retrying (attempt ${attempt + 1} of 3).`);
      await delay(100 * 2 ** (attempt - 1), signal);
    }
  }
}
