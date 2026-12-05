// Bind an export to a trusted host observation and explicit historical inventory.
// The caller obtains both from the authenticated host/catalogue, never from a
// journal or an untrusted client request. This is not an authorization endpoint.
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u;
const UPDATE = /^upd_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const validId = value => typeof value === "string" && ID.test(value);
const fail = code => { throw new Error(code); };

export function createJournalBindingResolver(context, entries) {
  if (!context || !["oracle","windows"].includes(context.source) ||
      ![context.hostId,context.workspaceId,context.repositoryId,context.ownerId].every(validId) ||
      !Array.isArray(entries) || entries.length>10000) fail("MIGRATION_INVALID_BINDING_CONTEXT");
  const map=new Map();
  for(const entry of entries){
    if(!entry || typeof entry.updateId!=="string" || !UPDATE.test(entry.updateId) ||
       ![entry.ownerId,entry.repositoryId,entry.targetMaterializationId,entry.oracleHostId,entry.oracleWorkspaceId].every(validId) ||
       typeof entry.oracleOwnerScope!=="string" || !entry.oracleOwnerScope || entry.oracleOwnerScope.length>512 ||
       (entry.windowsHostId===undefined)!==(entry.windowsWorkspaceId===undefined) ||
       (entry.windowsHostId!==undefined && ![entry.windowsHostId,entry.windowsWorkspaceId].every(validId)) ||
       entry.verifiedHistoricalScope!==true || entry.repositoryId!==context.repositoryId || entry.ownerId!==context.ownerId ||
       map.has(entry.updateId)) fail("MIGRATION_INVALID_BINDING_INVENTORY");
    const expected= context.source==="oracle"
      ? [entry.oracleHostId,entry.oracleWorkspaceId]
      : [entry.windowsHostId,entry.windowsWorkspaceId];
    if (expected[0]!==context.hostId || expected[1]!==context.workspaceId) fail("MIGRATION_HOST_BINDING_MISMATCH");
    map.set(entry.updateId,Object.freeze({
      ownerId:entry.ownerId,repositoryId:entry.repositoryId,materializationId:entry.targetMaterializationId,
      oracleOwnerScope:entry.oracleOwnerScope,oracleWorkspaceId:entry.oracleWorkspaceId,
      companionExpected:entry.windowsHostId!==undefined,validatedHistoricalScope:true,
    }));
  }
  const source=context.source;
  return request=>request?.source===source ? map.get(request.updateId) : undefined;
}
