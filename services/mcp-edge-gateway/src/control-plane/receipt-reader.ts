import { connectorTokenMatches, jsonResponse } from "../protocol.js";
import type { ReceiptAdmissionSources, ReceiptSnapshotPageRequest } from "./receipt-fence-proof.js";

export const RECEIPT_READER_PATH = "/_internal/receipt-reader";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const SHA = /^[0-9a-f]{64}$/u;
const id = (value: unknown, prefix = ""): value is string =>
  typeof value === "string" && new RegExp("^" + prefix + UUID + "$","u").test(value);
const sha = (value: unknown): value is string => typeof value === "string" && SHA.test(value);
const exact = (value: unknown, fields: readonly string[]): value is Record<string,unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value,field));

export interface ReceiptReaderEnv {
  MCP_RECEIPT_READER_TOKEN?: string;
  MCP_RECEIPT_READER_BINDING?: string;
  MCP_OWNER_TOKEN?: string;
  MCP_CONNECTOR_TOKEN?: string;
  MCP_CONTRACT_PREPARE_TOKEN?: string;
  MCP_CREDENTIAL_QUALIFICATION_HMAC?: string;
}
type Binding = ReceiptAdmissionSources & { ownerUserId: string; recipientKeySha256: string; expiresAtMs: number };
const refused = (status: number) => jsonResponse({error:"receipt_reader_unavailable"},status);
function sources(value: unknown): value is ReceiptAdmissionSources["sources"] {
  return Array.isArray(value) && value.length > 0 && value.length <= 100 &&
    value.every(item => exact(item,["materializationId","digest"]) && id(item.materializationId,"mat_") && sha(item.digest)) &&
    new Set(value.map(item => item.materializationId)).size === value.length;
}
function binding(env: ReceiptReaderEnv): Binding | null {
  try {
    const raw = env.MCP_RECEIPT_READER_BINDING;
    if (!raw || raw.length > 32768) return null;
    const value: unknown = JSON.parse(raw);
    if (!exact(value,["ownerUserId","repositoryId","operationId","inventoryRevision","recipientKeySha256","expiresAtMs","sources"]) ||
        !id(value.ownerUserId,"usr_") || !id(value.repositoryId,"repo_") || !id(value.operationId) ||
        !sha(value.inventoryRevision) || !sha(value.recipientKeySha256) || !sources(value.sources) ||
        typeof value.expiresAtMs !== "number" || !Number.isSafeInteger(value.expiresAtMs) ||
        value.expiresAtMs <= Date.now() || value.expiresAtMs > Date.now()+30*60*1000) return null;
    return value as unknown as Binding;
  } catch { return null; }
}
/** The enrollment is deployment configuration, not caller supplied. No route
 * exists to enroll, rotate the recipient, acquire a hold or start activation. */
export async function authorizeReceiptReader(request: Request, env: ReceiptReaderEnv): Promise<Binding | Response> {
  const url = new URL(request.url);
  if (url.pathname !== RECEIPT_READER_PATH || url.search || request.method !== "POST") return refused(404);
  const token = env.MCP_RECEIPT_READER_TOKEN;
  if (!sha(token) || [env.MCP_OWNER_TOKEN,env.MCP_CONNECTOR_TOKEN,env.MCP_CONTRACT_PREPARE_TOKEN,
      env.MCP_CREDENTIAL_QUALIFICATION_HMAC].some(other => other?.trim() === token)) return refused(503);
  if (!await connectorTokenMatches(request.headers.get("authorization"),token)) return refused(401);
  const enrolled = binding(env);
  return enrolled ?? refused(503);
}
async function readJson(request: Request): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/iu.test(request.headers.get("content-type")??"")) throw Error();
  const reader = request.body?.getReader();
  if (!reader) throw Error();
  const decoder = new TextDecoder("utf-8",{fatal:true});
  let text = "", bytes = 0;
  try {
    while(true) {
      const next=await reader.read();
      if(next.done) break;
      bytes+=next.value.byteLength;
      if(bytes>32768){await reader.cancel();throw Error();}
      text+=decoder.decode(next.value,{stream:true});
    }
    return JSON.parse(text+decoder.decode());
  } finally { reader.releaseLock(); }
}
async function recipientMatches(value: unknown, expected: string): Promise<boolean> {
  if (typeof value !== "string" || value.length > 1024 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) return false;
  try {
    const bytes=Uint8Array.from(atob(value),c=>c.charCodeAt(0));
    if (btoa(String.fromCharCode(...bytes)) !== value) return false;
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),b=>b.toString(16).padStart(2,"0")).join("");
    if (digest!==expected) return false;
    const key=await crypto.subtle.importKey("spki",bytes,{name:"RSA-OAEP",hash:"SHA-256"},false,["encrypt"]);
    const algorithm = key.algorithm as { modulusLength?: number; publicExponent?: Uint8Array };
    return algorithm.modulusLength===3072 && String(algorithm.publicExponent)==="1,0,1";
  } catch { return false; }
}
type Ports = {
  inspect: (owner: string,input: ReceiptAdmissionSources)=>Promise<unknown>;
  verify: (owner: string,input: ReceiptAdmissionSources)=>Promise<unknown>;
  page: (owner: string,input: ReceiptSnapshotPageRequest)=>Promise<unknown>;
};
export async function handleReceiptReader(request: Request, env: ReceiptReaderEnv, ports: Ports): Promise<Response> {
  const enrolled=await authorizeReceiptReader(request,env);
  if(enrolled instanceof Response) return enrolled;
  try {
    const body=await readJson(request);
    if(request.signal.aborted || enrolled.expiresAtMs<=Date.now()) return refused(409);
    if (!body || typeof body!=="object" || Array.isArray(body)) return refused(400);
    const req=body as Record<string,unknown>;
    const base=["action","repositoryId","operationId","inventoryRevision"];
    if(req.repositoryId!==enrolled.repositoryId || req.operationId!==enrolled.operationId ||
        req.inventoryRevision!==enrolled.inventoryRevision) return refused(403);
    const admission={repositoryId:enrolled.repositoryId,operationId:enrolled.operationId,
      inventoryRevision:enrolled.inventoryRevision,sources:enrolled.sources};
    let result: unknown;
    if(req.action==="inspect" && exact(req,base)) result=await ports.inspect(enrolled.ownerUserId,admission);
    else if(req.action==="verify" && exact(req,[...base,"sources"]) && sources(req.sources) &&
      req.sources.length===enrolled.sources.length && req.sources.every(source=>enrolled.sources.some(approved=>
        approved.materializationId===source.materializationId && approved.digest===source.digest))) {
      result=await ports.verify(enrolled.ownerUserId,admission);
    } else if(req.action==="page" && exact(req,[...base,"materializationId","digest","layout","offset","recipientKey"]) &&
      typeof req.materializationId==="string" && typeof req.digest==="string" && req.layout==="external" &&
      typeof req.offset==="number" && Number.isSafeInteger(req.offset) && req.offset>=0 && req.offset<=10000 &&
      enrolled.sources.some(source=>source.materializationId===req.materializationId && source.digest===req.digest) &&
      typeof req.recipientKey==="string" && await recipientMatches(req.recipientKey,enrolled.recipientKeySha256)) {
      if(request.signal.aborted || enrolled.expiresAtMs<=Date.now()) return refused(409);
      result=await ports.page(enrolled.ownerUserId,{repositoryId:enrolled.repositoryId,operationId:enrolled.operationId,
        inventoryRevision:enrolled.inventoryRevision,materializationId:req.materializationId,digest:req.digest,
        layout:"external",offset:req.offset,recipientKey:req.recipientKey});
    } else return refused(403);
    if(result==null || request.signal.aborted || enrolled.expiresAtMs<=Date.now()) return refused(409);
    return jsonResponse({result});
  } catch { return refused(409); }
}
