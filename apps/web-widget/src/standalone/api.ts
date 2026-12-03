export class ApiError extends Error {
  constructor(readonly code:string, readonly status:number, readonly retryAfter?:number) { super(code); }
}

interface RequestOptions {
  method?:'GET'|'POST'|'PATCH';
  body?:unknown;
  idempotencyKey?:string;
  viewId?:string;
  signal?:AbortSignal;
}

export async function api<T>(path:string, options:RequestOptions = {}):Promise<T> {
  if (!/^\/[a-z][a-zA-Z0-9/_.-]*$/.test(path) || path.includes('..')) throw new Error('Invalid API path');
  const method=options.method ?? (options.body === undefined?'GET':'POST');
  const headers:Record<string,string> = {};
  if (method!=='GET') headers['Content-Type']='application/json';
  if(options.idempotencyKey) headers['Idempotency-Key']=options.idempotencyKey;
  if(options.viewId) headers['X-Kidbot-View']=options.viewId;
  const res=await fetch('/api/v1'+path,{method,headers,signal:options.signal,
    cache:'no-store',credentials:'same-origin',redirect:'error',referrerPolicy:'no-referrer',
    body:method==='GET'?undefined:JSON.stringify(options.body??{})});
  if(!res.ok) {
    const info=await res.json().catch(()=>null);
    throw new ApiError(info?.error?.code??'service_unavailable',res.status,
      Number(res.headers.get('Retry-After')) || undefined);
  }
  return res.status===204 ? undefined as T : res.json();
}
