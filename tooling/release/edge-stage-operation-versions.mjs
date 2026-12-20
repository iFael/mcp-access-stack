export const WORKER="mcp-access-stack";
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACCOUNT=/^[0-9a-f]{32}$/;
function fail(code){throw Error("EDGE_CAS_STAGE_OPERATION_"+code);}
const isObject=o=>o!==null&&typeof o==="object"&&!Array.isArray(o);
export function operationTag(id){if(typeof id!=="string"||!UUID.test(id))fail("ID_INVALID");return "mcp-edge-stage-"+id;}
function safeInt(value){return Number.isSafeInteger(value)&&value>=0;}
export async function verifyOperationVersions({accountId,operationId,expectedVersionId=null,perPage=20,maxPages=128,readPage,settle=async()=>{}}){
  if(typeof accountId!=="string"||!ACCOUNT.test(accountId)||typeof readPage!=="function"||typeof settle!=="function"||
    !safeInt(perPage)||perPage<1||perPage>100||!safeInt(maxPages)||maxPages<1||maxPages>128||
    (expectedVersionId!==null&&(typeof expectedVersionId!=="string"||!UUID.test(expectedVersionId)))) fail("INPUT_INVALID");
  const tag=operationTag(operationId);
  const base="https://api.cloudflare.com/client/v4/accounts/"+accountId+"/workers/workers/"+WORKER+"/versions";
  async function pageData(page) {
    // Production caller must use bounded JSON and GET with no redirects; do not log provider payloads.
    const datum=await readPage(base+"?page="+page+"&per_page="+perPage);
    const meta=datum?.result_info;
    if(datum?.success!==true||!Array.isArray(datum.result)||!isObject(meta)||meta.page!==page||meta.per_page!==perPage||
        !safeInt(meta.total_count)||!safeInt(meta.total_pages)||
        meta.total_pages!==Math.max(1,Math.ceil(meta.total_count/perPage))||meta.total_pages>maxPages) fail("INVENTORY_INCOMPLETE");
    const expected=Math.min(perPage,Math.max(0,meta.total_count-(page-1)*perPage));
    if(datum.result.length!==expected) fail("INVENTORY_PAGE_LENGTH");
    const items=datum.result.map(entry=>{
      if(typeof entry?.id!=="string"||!UUID.test(entry.id)||("annotations" in entry&&!isObject(entry.annotations))) fail("VERSION_INVALID");
      const t=entry.annotations?.["workers/tag"];
      if(t!==undefined&&(typeof t!=="string"||t.length>100))fail("TAG_INVALID");
      return [entry.id,t===tag];
    });
    return {totals:[meta.total_count,meta.total_pages],items};
  }
  async function sweep(){
    const hits=[];
    const seen=new Set();
    let totals;
    let firstFingerprint;
    for(let page=1;!totals||page<=totals[1];page++){
      const scan=await pageData(page);
      if(!totals){totals=scan.totals;firstFingerprint=JSON.stringify(scan.items);}
      else if(scan.totals[0]!==totals[0]||scan.totals[1]!==totals[1])fail("INVENTORY_MOVED");
      for(const [id,tagged] of scan.items){if(seen.has(id))fail("DUPLICATE_ID");seen.add(id);if(tagged)hits.push(id);}
    }
    const renewed=await pageData(1);
    if(seen.size!==totals[0]||renewed.totals[0]!==totals[0]||renewed.totals[1]!==totals[1]||
     JSON.stringify(renewed.items)!==firstFingerprint)fail("INVENTORY_MOVED");
    return {hits:hits.sort(), ids:[...seen].sort()};
  }
  const a=await sweep();
  await settle();
  const b=await sweep();
  if(JSON.stringify(a)!==JSON.stringify(b))fail("INVENTORY_MOVED");
  const hits=b.hits;
  if(expectedVersionId===null){if(hits.length!==0)fail("TAG_ALREADY_USED");return {count:0};}
  if(hits.length!==1)fail(hits.length===0?"CANDIDATE_NOT_OBSERVED":"MULTIPLE_CANDIDATES");
  if(hits[0]!==expectedVersionId)fail("RECEIPT_MISMATCH");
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
