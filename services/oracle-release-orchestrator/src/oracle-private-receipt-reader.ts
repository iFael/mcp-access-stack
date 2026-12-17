import type { PrivateReceiptMigrationPorts } from "./receipt-migration-coordinator.js";

type Reader = Pick<PrivateReceiptMigrationPorts,"inspectHold"|"verifySources"|"readPage">;
export interface OraclePrivateReceiptReaderOptions {
  readonly endpoint: string;
  /** Independent reader secret from protected host configuration. */
  readonly token: () => Promise<string>;
  readonly fetchImpl?: typeof fetch;
}
async function readBounded(response: Response): Promise<unknown> {
  const reader=response.body?.getReader();
  if(!reader) throw Error("RECEIPT_READER_RESPONSE_INVALID");
  const decoder=new TextDecoder("utf-8",{fatal:true});
  let text="", size=0;
  try {
    while(true) {
      const next=await reader.read();
      if(next.done) break;
      size+=next.value.byteLength;
      if(size>3*1024*1024){await reader.cancel();throw Error("RECEIPT_READER_RESPONSE_TOO_LARGE");}
      text+=decoder.decode(next.value,{stream:true});
    }
    return JSON.parse(text+decoder.decode());
  } finally { reader.releaseLock(); }
}
/** Only the three observation ports are supplied. Approval and activation
 * remain independently authorized, never derived from this reader token. */
export function createOraclePrivateReceiptReader(options:OraclePrivateReceiptReaderOptions):Reader {
  const endpoint=new URL(options.endpoint);
  if(endpoint.protocol!=="https:" || !endpoint.hostname.toLowerCase().endsWith(".workers.dev") ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
    (endpoint.port!=="" && endpoint.port!=="443") || endpoint.pathname!=="/_internal/receipt-reader")
    throw Error("RECEIPT_READER_ENDPOINT_INVALID");
  async function read<T>(body:object):Promise<T> {
    try {
      const token=await options.token();
      if(!/^[0-9a-f]{64}$/u.test(token)) throw Error();
      const response=await (options.fetchImpl??fetch)(endpoint.href,{
        method:"POST",headers:{"authorization":"Bearer "+token,"content-type":"application/json"},
        body:JSON.stringify(body),redirect:"error",cache:"no-store",signal:AbortSignal.timeout(60_000),
      });
      if(response.status!==200 || !/^application\/json\b/iu.test(response.headers.get("content-type")??"")) throw Error();
      const result=await readBounded(response);
      if(!result || typeof result!=="object" || Array.isArray(result) ||
        Object.keys(result).length!==1 || !Object.hasOwn(result,"result")) throw Error();
      return (result as {result:T}).result;
    } catch { throw Error("RECEIPT_READER_UNAVAILABLE"); }
  }
  return {
    inspectHold:({repositoryId,operationId,inventoryRevision})=>read({action:"inspect",repositoryId,operationId,inventoryRevision}),
    verifySources:input=>read({...input,action:"verify"}),
    readPage:input=>read({...input,action:"page"}),
  };
}
