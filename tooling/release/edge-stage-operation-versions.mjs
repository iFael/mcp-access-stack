export const WORKER="mcp-access-stack";
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACCOUNT=/^[0-9a-f]{32}$/;
function fail(code){throw Error("EDGE_CAS_STAGE_OPERATION_"+code);}
const isObject=o=>o!==null&&typeof o==="object"&&!Array.isArray(o);
export function operationTag(id){if(typeof id!=="string"||!UUID.test(id))fail("ID_INVALID");return "mcp-edge-stage-"+id;}
function safeInt(value){return Number.isSafeInteger(value)&&value>=0;}
export async function verifyOperationVersions({accountId,operationId,requiredActiveVersionId,expectedVersionId=null,
  verifyInheritance=false,perPage=20,maxPages=128,readPage,settle=async()=>{}}){
  if(typeof accountId!=="string"||!ACCOUNT.test(accountId)||typeof readPage!=="function"||typeof settle!=="function"||
    typeof verifyInheritance!=="boolean"||
    !safeInt(perPage)||perPage<1||perPage>100||!safeInt(maxPages)||maxPages<1||maxPages>128||
    typeof requiredActiveVersionId!=="string"||!UUID.test(requiredActiveVersionId)||
    (expectedVersionId!==null&&(typeof expectedVersionId!=="string"||!UUID.test(expectedVersionId)))) fail("INPUT_INVALID");
  const tag=operationTag(operationId);
  const base="https://api.cloudflare.com/client/v4/accounts/"+accountId+"/workers/workers/"+WORKER+"/versions";
  async function pageData(page) {
    const datum=await readPage(base+"?page="+page+"&per_page="+perPage);
    if(datum?.success!==true||!Array.isArray(datum.result)) fail("INVENTORY_FORMAT_INVALID");
    if(datum.errors!==undefined&&datum.errors!==null&&(!Array.isArray(datum.errors)||datum.errors.length))
      fail("INVENTORY_ERRORS");
    if("result_info" in datum&&!isObject(datum.result_info)) fail("INVENTORY_METADATA_INVALID");
    const meta=datum.result_info??{};
    for(const key of ["page","per_page","count","total_count","total_pages"]){
      if(key in meta&&!safeInt(meta[key])) fail("INVENTORY_METADATA_INVALID");
    }
    if(("page" in meta&&meta.page!==page)||("per_page" in meta&&(meta.per_page<1||meta.per_page>perPage)))
      fail("INVENTORY_METADATA_INVALID");
    if("total_pages" in meta&&meta.total_pages>maxPages) fail("INVENTORY_CAP");
    if(datum.result.length>(meta.per_page??perPage)||("count" in meta&&meta.count!==datum.result.length))
      fail("INVENTORY_PAGE_LENGTH");
    const items=datum.result.map(entry=>{
      if(typeof entry?.id!=="string"||!UUID.test(entry.id)||("annotations" in entry&&!isObject(entry.annotations))) fail("VERSION_INVALID");
      const t=entry.annotations?.["workers/tag"];
      if(t!==undefined&&(typeof t!=="string"||t.length>100)) fail("TAG_INVALID");
      if(verifyInheritance&&(!safeInt(entry.number)||entry.number<1)) fail("VERSION_NUMBER_UNVERIFIED");
      return [entry.id,t===tag,verifyInheritance?entry.number:null];
    });
    return {meta,items};
  }
  async function sweep(){
    const hits=[],seen=new Set(),coverage={},numbers=new Map();
    function mergeMetadata(meta){
      for(const key of ["per_page","total_count","total_pages"]){
        if(!(key in meta)) continue;
        if(key in coverage&&coverage[key]!==meta[key]) fail("INVENTORY_MOVED");
        coverage[key]=meta[key];
      }
    }
    let firstFingerprint;
    // Cloudflare's V4PagePaginationArray increments the page until result:[].
    // A short page or missing result_info is not evidence of exhaustion.
    for(let page=1;page<=maxPages+1;page++){
      const {meta,items}=await pageData(page);
      mergeMetadata(meta);
      if(items.length>(coverage.per_page??perPage)) fail("INVENTORY_PAGE_LENGTH");
      if(page===1) firstFingerprint=JSON.stringify(items);
      if(items.length===0){
        if(page===1) fail("INVENTORY_EMPTY");
        if(!seen.has(requiredActiveVersionId)) fail("ACTIVE_VERSION_NOT_OBSERVED");
        const renewed=await pageData(1);
        mergeMetadata(renewed.meta);
        if(JSON.stringify(renewed.items)!==firstFingerprint) fail("INVENTORY_MOVED");
        if(("total_count" in coverage&&coverage.total_count!==seen.size)||
          ("total_pages" in coverage&&coverage.total_pages!==page-1)) fail("INVENTORY_TOTAL_MISMATCH");
        const latest=verifyInheritance?[...numbers.entries()].sort((a,b)=>b[0]-a[0]).slice(0,2):[];
        return {hits:hits.sort(),ids:[...seen].sort(),latest,pages:page-1,
          coverage:[coverage.per_page??null,coverage.total_count??null,coverage.total_pages??null]};
      }
      if(page>maxPages) fail("INVENTORY_CAP");

      for(const [id,tagged,number] of items){
        if(verifyInheritance){
          if(numbers.has(number)) fail("DUPLICATE_VERSION_NUMBER");
          numbers.set(number,id);
        }
        if(seen.has(id)) fail("DUPLICATE_ID");
        seen.add(id);if(tagged) hits.push(id);
      }
    }
    fail("INVENTORY_CAP");
  }
  const a=await sweep();
  await settle();
  const b=await sweep();
  if(JSON.stringify(a)!==JSON.stringify(b)) fail("INVENTORY_MOVED");
  if(verifyInheritance){
    const [latest,prior]=b.latest;
    if(!latest||latest[1] !== (expectedVersionId??requiredActiveVersionId) ||
      (expectedVersionId!==null&&(!prior||prior[1]!==requiredActiveVersionId||latest[0]!==prior[0]+1)))
      fail("SECRET_INHERITANCE_PREDECESSOR_UNVERIFIED");
  }
  const hits=b.hits;
  if(expectedVersionId===null){if(hits.length!==0) fail("TAG_ALREADY_USED");return {count:0};}
  if(hits.length!==1) fail(hits.length===0?"CANDIDATE_NOT_OBSERVED":"MULTIPLE_CANDIDATES");
  if(hits[0]!==expectedVersionId) fail("RECEIPT_MISMATCH");
  return {count:1,versionId:hits[0]};
}

// Live adapter is read-only, limited to the fixed endpoint constructed above.
export async function readCloudflareOperationVersions(input, {fetchImpl=fetch, now=Date.now, sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}){
  if(typeof input?.token!=="string"||input.token.length<12)fail("TOKEN_MISSING");
  const deadline=now()+60_000;
  const maxBytes=1_048_576;
  return verifyOperationVersions({...input,settle:()=>sleep(2000),readPage:async url=>{
    let response;
    const remaining=deadline-now();
    if(remaining<=0)fail("INVENTORY_DEADLINE");
    try{
      response=await fetchImpl(url,{method:"GET",redirect:"error",signal:AbortSignal.timeout(Math.min(10_000,remaining)),
        headers:{authorization:"Bearer "+input.token,accept:"application/json"}});
    }catch{fail("INVENTORY_UNAVAILABLE");}
    if(response.status!==200){if(response.status===403)fail("INVENTORY_FORBIDDEN");fail("INVENTORY_UNAVAILABLE");}
    const reader=response.body?.getReader();
    if(!reader)fail("INVENTORY_INVALID_JSON");
    const decoder=new TextDecoder("utf-8",{fatal:true});
    let text="",len=0;
    try{
      while(true){
        const {done,value}=await reader.read();
        if(done)break;
        len+=value.byteLength;
        if(len>maxBytes){await reader.cancel().catch(()=>{});fail("INVENTORY_TOO_LARGE");}
        text+=decoder.decode(value,{stream:true});
      }
      return JSON.parse(text+decoder.decode());
    }catch(error){
      if(error?.message==="EDGE_CAS_STAGE_OPERATION_INVENTORY_TOO_LARGE")throw error;
      fail("INVENTORY_INVALID_JSON");
    }finally{reader.releaseLock();}
  }});
}
