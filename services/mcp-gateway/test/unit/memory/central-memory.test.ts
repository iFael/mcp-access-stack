import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "@jest/globals";
import { CentralMemoryStore, LEGACY_CODEX_FILES, type MemoryMutation } from "../../../src/memory/central-memory.js";

const repo = "repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767";
const secondRepo = "repo_211ade70-85c8-409b-90ce-a0bb0f18dc8a";
const owner = "user:alice";
const folders: string[] = [];
const create = () => {
  const root = mkdtempSync(path.join(os.tmpdir(),"memory-test-"));
  folders.push(root);
  const releaseRoot = path.join(root,"releases");
  mkdirSync(releaseRoot);
  const databasePath = path.join(root,"state","central-memory.sqlite");
  const db = CentralMemoryStore.open(databasePath,releaseRoot);
  return {db,databasePath,releaseRoot,root};
};
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir,{recursive:true,force:true});
});
const mutation = (overrides: Partial<MemoryMutation> = {}): MemoryMutation => ({
  repositoryId:repo,operationId:"operation:0001",action:"create",recordId:"record:1",
  expectedRevision:0,kind:"decision",confidence:"user_reported",
  title:"Use official MCP",content:"The user authorized native-only operations",
  evidenceRefs:["chat:decision:1"],...overrides,
});

describe("Oracle Central Memory store", () => {
  it("ranks similarly worded active and resolved records only inside the selected memory", () => {
    const {db}=create();
    const query="recuperacao conexao npm Windows";
    try {
      const active=mutation({recordId:"record:active",operationId:"operation:active",
        title:"Recuperação de conexão Windows",content:"O npm baixou pacotes na segunda tentativa."});
      const resolved=mutation({recordId:"record:resolved",operationId:"operation:resolved",
        title:"Falha na conexão Windows",content:"Timeout do npm no registro da execução anterior."});
      db.update(owner,active);
      db.update(owner,resolved);
      db.update(owner,{repositoryId:repo,action:"resolve",expectedRevision:1,
        recordId:resolved.recordId,operationId:"operation:resolve-match"});
      db.update(owner,mutation({recordId:"record:one-word",operationId:"operation:single",
        title:"Outro assunto",content:"Windows aparece uma única vez."}));
      db.update(owner,mutation({recordId:"record:substrings",operationId:"operation:substrings",
        title:"Abrecuperacao buscaconexao extraWindows",content:"supernpm e nada mais."}));
      db.update(owner,{...active,recordId:"governance:policy:matching",operationId:"operation:policy"});
      db.update(owner,{...active,repositoryId:secondRepo,operationId:"operation:outside-repo"});
      db.update("user:bob",active);

      const matches=db.context(owner,repo,query,8,"similar");
      expect(matches.records.map(({recordId,status})=>({recordId,status}))).toEqual([
        {recordId:"record:active",status:"active"},
        {recordId:"record:resolved",status:"resolved"},
      ]);
      expect(matches.archiveMatches).toEqual([]);
      expect(db.context(owner,repo,query,1,"similar").records).toEqual(matches.records.slice(0,1));
      expect(db.context(owner,repo,query).records).toEqual([]);
      expect(db.context(owner,repo,"governance:",8).records.map(r=>r.recordId))
        .toEqual(["governance:policy:matching"]);
      expect(db.context(owner,repo,"recuperacao repetida",8,"similar").records).toEqual([]);
      expect(()=>db.context(owner,repo,"Windows",8,"similar")).toThrow("MEMORY_QUERY_INVALID");
      expect(()=>db.context(owner,repo,"governance:policy:matching",8,"similar"))
        .toThrow("MEMORY_QUERY_INVALID");
      expect(db.history(owner,repo,resolved.recordId).map(r=>r.revision)).toEqual([1,2]);
    } finally {
      db.close();
    }
  });

  it("rejects exact active duplicates inside the same owner, repository and record namespace", () => {
    const {db,databasePath,releaseRoot}=create();
    const writer=CentralMemoryStore.open(databasePath,releaseRoot);
    try {
      expect(writer.context(owner,repo).totalActive).toBe(0);
      const first=db.update(owner,mutation()).record;
      const duplicate=mutation({recordId:"record:duplicate",operationId:"operation:duplicate"});
      expect(()=>writer.update(owner,duplicate)).toThrow(expect.objectContaining({
        message:"MEMORY_DUPLICATE_RECORD",cause:first.recordId,
      }));
      expect(writer.history(owner,repo,duplicate.recordId)).toEqual([]);
      expect(writer.context(owner,repo,first.recordId).records).toEqual([first]);

      const differentEvidence={...duplicate,evidenceRefs:["chat:decision:2"]};
      expect(writer.update(owner,differentEvidence).record.revision).toBe(1);
      expect(()=>writer.update(owner,{
        ...duplicate,action:"revise",expectedRevision:1,operationId:"operation:duplicate-revision",
      })).toThrow("MEMORY_DUPLICATE_RECORD");
      expect(writer.history(owner,repo,duplicate.recordId)).toHaveLength(1);
      expect(writer.update("user:bob",duplicate).record.repositoryId).toBe(repo);
      expect(writer.update(owner,{...duplicate,repositoryId:secondRepo,
        operationId:"operation:another-repo"}).record.repositoryId).toBe(secondRepo);
      const policy=mutation({recordId:"governance:policy:reuse",operationId:"operation:governance"});
      expect(writer.update(owner,policy).record.recordId).toBe(policy.recordId);

      db.update(owner,{repositoryId:repo,recordId:first.recordId,operationId:"operation:resolve-copy",
        action:"resolve",expectedRevision:1});
      expect(writer.update(owner,{
        ...duplicate,action:"revise",expectedRevision:1,operationId:"operation:allowed-revision",
      }).record.revision).toBe(2);
      expect(writer.history(owner,repo,first.recordId).map(r=>r.status)).toEqual(["active","resolved"]);
    } finally {
      writer.close();
      db.close();
    }
  });

  it("keeps an unchanged revision out of history while enforcing exact CAS and write replay", () => {
    const {db,databasePath,releaseRoot}=create();
    const unchanged=mutation({action:"revise",expectedRevision:1,operationId:"operation:unchanged"});
    let first: ReturnType<CentralMemoryStore["update"]>;
    try {
      first=db.update(owner,mutation());
      expect(()=>db.update(owner,unchanged)).toThrow("MEMORY_UNCHANGED");
      expect(()=>db.update(owner,{...unchanged,expectedRevision:2})).toThrow("MEMORY_CAS_CONFLICT");
      expect(db.update(owner,mutation())).toEqual({...first,replayed:true});
      expect(db.history(owner,repo,first.record.recordId)).toEqual([first.record]);
    } finally {
      db.close();
    }

    const reopened=CentralMemoryStore.open(databasePath,releaseRoot);
    try {
      expect(()=>reopened.update(owner,unchanged)).toThrow("MEMORY_UNCHANGED");
      const revised=reopened.update(owner,{...unchanged,operationId:"operation:meaningful",
        content:"New verified decision"});
      expect(revised.record.revision).toBe(2);
      expect(()=>reopened.update(owner,unchanged)).toThrow("MEMORY_CAS_CONFLICT");
      expect(reopened.history(owner,repo,first.record.recordId)).toEqual([first.record,revised.record]);
    } finally {
      reopened.close();
    }
  });

  it("activates legacy authority only after a complete import and curated decision",()=>{
    const {db,databasePath,releaseRoot}=create();
    expect(db.context(owner,repo).legacyStatus).toBe("none");
    const docs=(["oracle","windows"] as const).flatMap(surface=>
      LEGACY_CODEX_FILES.map(filename=>{
        const content="# "+surface+" "+filename+"\nHistory\n";
        return {surface,filename,content,
          contentSha256:createHash("sha256").update(content).digest("hex")};
      }));
    const archived=db.importLegacySources(owner,repo,docs);
    expect(db.context(owner,repo).legacyStatus).toBe("imported");
    expect(db.primaryRepositoryId(owner)).toBeNull();
    expect(()=>db.activateLegacyAuthority(owner,repo,
      "operation:activate:1",archived.importHash,"f".repeat(64)))
      .toThrow("MEMORY_ACTIVATION_CURATED_DECISION_REQUIRED");
    db.update(owner,mutation());
    expect(()=>db.activateLegacyAuthority(owner,repo,
      "operation:activate:1",archived.importHash,"f".repeat(64)))
      .toThrow("MEMORY_ACTIVATION_CURATED_DECISION_REQUIRED");
    const kinds=["decision","context","task"] as const;
    kinds.forEach((kind,index)=>db.update(owner,mutation({
      operationId:"operation:curated:"+index,recordId:"record:curated:"+index,
      kind,evidenceRefs:docs.slice(index*4,index*4+4).map(doc=>
        "legacy:"+doc.surface+":"+doc.filename+":"+doc.contentSha256),
    })));
    const active=db.activateLegacyAuthority(owner,repo,
      "operation:activate:1",archived.importHash,"f".repeat(64));
    expect(active).toMatchObject({replayed:false,archiveDigest:"f".repeat(64)});
    expect(db.context(owner,repo).legacyStatus).toBe("active");
    expect(db.primaryRepositoryId(owner)).toBe(repo);
    expect(db.activateLegacyAuthority(owner,repo,
      "operation:activate:1",archived.importHash,"f".repeat(64)))
      .toMatchObject({...active,replayed:true});
    expect(()=>db.activateLegacyAuthority(owner,repo,
      "operation:activate:2",archived.importHash,"f".repeat(64)))
      .toThrow("MEMORY_ACTIVATION_CONFLICT");
    expect(db.context(owner,secondRepo).legacyStatus).toBe("none");
    db.close();
    const reopened=CentralMemoryStore.open(databasePath,releaseRoot);
    expect(reopened.context(owner,repo).legacyStatus).toBe("active");
    reopened.close();
  });

  it("imports both six-file legacy surfaces losslessly in one transaction",()=>{
    const {db,databasePath,releaseRoot}=create();
    const documents=(["oracle","windows"] as const).flatMap(surface=>
      LEGACY_CODEX_FILES.map(filename=>{
        const content=surface+":"+filename+"\\n# preserved\\n";
        return {surface,filename,content,
          contentSha256:createHash("sha256").update(content).digest("hex")};
      }));
    expect(()=>db.importLegacySources(owner,repo,documents.slice(0,11)))
      .toThrow("MEMORY_IMPORT_INCOMPLETE");
    expect(db.readLegacySource(owner,repo,"oracle","DECISIONS.md")).toBeNull();
    const imported=db.importLegacySources(owner,repo,documents);
    expect(imported).toMatchObject({filesImported:12,replayed:false});
    expect(db.importLegacySources(owner,repo,documents)).toMatchObject({
      importHash:imported.importHash,replayed:true,
    });
    const changed=documents.map(doc=>doc.filename==="DECISIONS.md" && doc.surface==="windows"
      ? {...doc,content:"altered",contentSha256:createHash("sha256").update("altered").digest("hex")}
      : doc);
    expect(()=>db.importLegacySources(owner,repo,changed))
      .toThrow("MEMORY_IMPORT_CONFLICT");
    const tampered=documents.map((doc,i)=>i===0?{...doc,contentSha256:"0".repeat(64)}:doc);
    expect(()=>db.importLegacySources(owner,repo,tampered))
      .toThrow("MEMORY_IMPORT_SOURCE_MISMATCH");
    expect(db.readLegacySource(owner,repo,"windows","DECISIONS.md")).toEqual({
      content:"windows:DECISIONS.md\\n# preserved\\n",
      contentSha256:documents.find(doc=>doc.surface==="windows"&&doc.filename==="DECISIONS.md")!.contentSha256,
    });
    expect(db.readLegacySource("user:bob",repo,"windows","DECISIONS.md")).toBeNull();
    db.close();
    const reopened=CentralMemoryStore.open(databasePath,releaseRoot);
    expect(reopened.readLegacySource(owner,repo,"oracle","CURRENT_TASK.md")?.content)
      .toContain("preserved");
    reopened.close();
  });

  it("reconstructs a fresh Oracle authority from off-host hash-chained events",()=>{
    const origin=create();
    const firstMutation=mutation();
    const first=origin.db.update(owner,firstMutation);
    const secondMutation=mutation({
      action:"revise",expectedRevision:1,operationId:"operation:0002",
      title:"Version two",content:"The source of truth is the Oracle database",
    });
    const second=origin.db.update(owner,secondMutation);
    const event=(record:typeof first.record,operationId:string,previousDigest:string)=>{
      const recordDigest=createHash("sha256").update(JSON.stringify(record)).digest("hex");
      const chainDigest=createHash("sha256").update(
        previousDigest+":"+operationId+":"+recordDigest).digest("hex");
      return {version:1 as const,operationId,record,recordDigest,previousDigest,chainDigest};
    };
    const one=event(first.record,firstMutation.operationId,"0".repeat(64));
    const two=event(second.record,secondMutation.operationId,one.chainDigest);
    const restored=create();
    const archiveDigest=createHash("sha256").update(JSON.stringify([one,two])).digest("hex");
    const receipt=restored.db.restoreVerifiedEvents(owner,repo,[one,two],archiveDigest);
    expect(receipt).toMatchObject({events:2,records:1,replayed:false});
    expect(restored.db.restoreVerifiedEvents(owner,repo,[one,two],archiveDigest))
      .toMatchObject({...receipt,replayed:true});
    expect(restored.db.context(owner,repo).records)
      .toEqual(origin.db.context(owner,repo).records);
    expect(restored.db.history(owner,repo,"record:1"))
      .toEqual(origin.db.history(owner,repo,"record:1"));
    expect(restored.db.update(owner,firstMutation)).toEqual({...first,replayed:true});
    expect(restored.db.update(owner,secondMutation)).toEqual({...second,replayed:true});
    origin.db.close();restored.db.close();
  });

  it("never partially restores a corrupt or incomplete archive",()=>{
    const source=create();
    const first=source.db.update(owner,mutation());
    const digest=createHash("sha256").update(JSON.stringify(first.record)).digest("hex");
    const entry={version:1 as const,operationId:"operation:0001",record:first.record,
      recordDigest:digest,previousDigest:"0".repeat(64),
      chainDigest:createHash("sha256").update("0".repeat(64)+":operation:0001:"+digest).digest("hex")};
    const target=create();
    const incorrect=[{...entry,record:{...entry.record,content:"tampered"}}];
    const incorrectDigest=createHash("sha256").update(JSON.stringify(incorrect)).digest("hex");
    expect(()=>target.db.restoreVerifiedEvents(owner,repo,incorrect,incorrectDigest))
      .toThrow("MEMORY_RESTORE_EVENT_CORRUPT");
    expect(target.db.context(owner,repo).records).toEqual([]);
    expect(target.db.history(owner,repo,"record:1")).toEqual([]);
    const digestOfArchive=createHash("sha256").update(JSON.stringify([entry])).digest("hex");
    expect(()=>target.db.restoreVerifiedEvents(owner,repo,[entry],"0".repeat(64)))
      .toThrow("MEMORY_RESTORE_ARCHIVE_MISMATCH");
    expect(target.db.restoreVerifiedEvents(owner,repo,[entry],digestOfArchive))
      .toMatchObject({records:1});
    const changed=[{...entry,operationId:"operation:9999"}];
    expect(()=>target.db.restoreVerifiedEvents(owner,repo,changed,
      createHash("sha256").update(JSON.stringify(changed)).digest("hex")))
      .toThrow("MEMORY_RESTORE_EVENT_CORRUPT");
    source.db.close();target.db.close();
  });

  it("persists across reopen, revisions, history and idempotent retries", () => {
    const {db,databasePath,releaseRoot} = create();
    const first=db.update(owner,mutation());
    expect(first).toMatchObject({replayed:false,record:{revision:1,status:"active"}});
    expect(db.update(owner,mutation())).toEqual({...first,replayed:true});
    expect(() => db.update(owner,mutation({title:"changed"}))).toThrow("MEMORY_IDEMPOTENCY_CONFLICT");
    expect(() => db.update(owner,mutation({operationId:"operation:0002"}))).toThrow("MEMORY_CAS_CONFLICT");
    const second=db.update(owner,mutation({
      action:"revise",expectedRevision:1,operationId:"operation:0003",
      title:"Native operations",content:"New approved decision",
    }));
    expect(second.record.revision).toBe(2);
    db.close();
    const reopened=CentralMemoryStore.open(databasePath,releaseRoot);
    expect(reopened.context(owner,repo)).toMatchObject({
      totalActive:1,records:[{revision:2,title:"Native operations"}],
    });
    const closed=reopened.update(owner,{
      repositoryId:repo,operationId:"operation:0004",action:"resolve",
      recordId:"record:1",expectedRevision:2,
    });
    expect(closed.record.status).toBe("resolved");
    expect(reopened.context(owner,repo).totalActive).toBe(0);
    expect(reopened.history(owner,repo,"record:1").map(v=>v.revision)).toEqual([1,2,3]);
    expect(() => reopened.update(owner,mutation({
      operationId:"operation:0005",action:"revise",expectedRevision:3,
    }))).toThrow("MEMORY_ALREADY_RESOLVED");
    reopened.close();
  });

  it("reads governance independently of incident priority, exact record IDs and owner/repository boundaries",()=>{
    const {db}=create();
    const rule=mutation({recordId:"governance:policy:security",operationId:"governance:001",
      title:"Security",content:"Complete rule "+"a".repeat(900)});
    db.update(owner,rule);
    db.update(owner,mutation({recordId:"governance:rule:runtime",operationId:"governance:002",title:"Runtime",content:"Current policy"}));
    db.update(owner,mutation({recordId:"incident:many",operationId:"governance:003",kind:"issue",confidence:"inferred",
      title:"Incident containing governance:",content:"Not a governing record"}));
    expect(db.context(owner,repo,"",1).records[0]?.kind).toBe("issue");
    expect(db.context(owner,repo,"governance:",12).records.map(r=>r.recordId)).toEqual(["governance:policy:security","governance:rule:runtime"]);
    expect(db.context(owner,repo,"governance:policy:security",1).records[0]?.content).toBe(rule.content);
    expect(db.context(owner,repo,"incident:many",1).records[0]?.recordId).toBe("incident:many");
    expect(db.context("user:bob",repo,"governance:",12).records).toEqual([]);
    expect(db.context(owner,secondRepo,"governance:",12).records).toEqual([]);
    expect(()=>db.update(owner,mutation({recordId:"governance:fake",operationId:"governance:004",kind:"note"}))).toThrow("MEMORY_GOVERNANCE_RECORD_INVALID");
    expect(()=>db.update(owner,mutation({recordId:"governance:fake",operationId:"governance:005",confidence:"inferred"}))).toThrow("MEMORY_GOVERNANCE_RECORD_INVALID");
    expect(()=>db.update(owner,mutation({recordId:"governance:oversized",operationId:"governance:006",content:"x".repeat(7800)}))).toThrow("MEMORY_GOVERNANCE_BRIEFING_BUDGET_EXCEEDED");
    const next=db.update(owner,{...rule,action:"revise",expectedRevision:1,operationId:"governance:007",content:"New rule"});
    expect(next.record.revision).toBe(2);
    expect(db.context(owner,repo,"governance:policy:security").records[0]?.content).toBe("New rule");
    db.update(owner,{repositoryId:repo,recordId:rule.recordId,operationId:"governance:008",action:"resolve",expectedRevision:2});
    expect(db.context(owner,repo,"governance:policy:security").records).toEqual([]);
    expect(db.history(owner,repo,rule.recordId).map(r=>r.revision)).toEqual([1,2,3]);
    db.close();
  });

  it("retrieves solved incidents by symptom without bringing them into active context",()=>{
    const {db}=create();
    const issue=mutation({recordId:"incident:relay-timeout",operationId:"incident:first",
      kind:"issue",confidence:"inferred",title:"BROWSER_RELAY_TIMEOUT",
      content:"Observed timeout; cause unknown",evidenceRefs:["mcp:task:123"]});
    db.update(owner,issue);
    db.update(owner,{...issue,action:"revise",expectedRevision:1,
      operationId:"incident:verified-fix",
      content:"BROWSER_RELAY_TIMEOUT; verified cause: relay expiry; fix: bounded reconnect test passed",
      evidenceRefs:["github:pr:300","test:relay:passed"]});
    db.update(owner,{repositoryId:repo,operationId:"incident:resolved",
      action:"resolve",recordId:"incident:relay-timeout",expectedRevision:2});
    expect(db.context(owner,repo).records).toEqual([]);
    expect(db.context(owner,repo).totalActive).toBe(0);
    const matches=db.context(owner,repo,"BROWSER_RELAY_TIMEOUT").records;
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({status:"resolved",kind:"issue",revision:3});
    expect(matches[0]?.content).toContain("verified cause");
    expect(db.context("user:bob",repo,"BROWSER_RELAY_TIMEOUT").records).toEqual([]);
    expect(db.context(owner,secondRepo,"BROWSER_RELAY_TIMEOUT").records).toEqual([]);
    db.close();
  });

  it("isolates users and repositories, and treats wildcard text literally", () => {
    const {db}=create();
    db.update(owner,mutation({title:"100% complete"}));
    expect(db.context("user:bob",repo).records).toEqual([]);
    expect(db.context(owner,secondRepo).records).toEqual([]);
    expect(db.context(owner,repo,"100%").records).toHaveLength(1);
    expect(db.context(owner,repo,"%").records).toHaveLength(1);
    expect(db.context(owner,repo,"___").records).toHaveLength(0);
    expect(() => db.context("session:anonymous",repo)).toThrow("MEMORY_IDENTITY_REQUIRED");
    expect(() => db.context(owner,"repo_not_valid")).toThrow("MEMORY_REPOSITORY_INVALID");
    db.close();
  });

  it("rejects invalid CAS, partial records, fake verified status and unsafe identifiers", () => {
    const {db}=create();
    expect(() => db.update(owner,mutation({confidence:"verified" as never})))
      .toThrow("MEMORY_CONTENT_INVALID");
    expect(() => db.update(owner,mutation({content:""}))).toThrow("MEMORY_CONTENT_INVALID");
    expect(() => db.update(owner,mutation({operationId:"x"}))).toThrow("MEMORY_IDENTIFIER_INVALID");
    expect(() => db.update(owner,mutation({expectedRevision:1}))).toThrow("MEMORY_REVISION_INVALID");
    expect(() => db.update(owner,mutation({
      action:"resolve",expectedRevision:1,title:"must not change",operationId:"operation:resolve",
    }))).toThrow("MEMORY_RESOLVE_FIELDS_INVALID");
    expect(db.context(owner,repo).records).toEqual([]);
    db.close();
  });

  it("refuses dangling symlink DB paths and snapshot destinations",async()=>{
    const {db,root,releaseRoot}=create();
    const dangling=path.join(root,"state","dangling.sqlite");
    const escaped=path.join(root,"escaped.sqlite");
    symlinkSync(escaped,dangling);
    expect(()=>CentralMemoryStore.open(dangling,releaseRoot)).toThrow("MEMORY_PATH_INVALID");
    expect(existsSync(escaped)).toBe(false);
    const output=path.join(root,"outside-snapshot.sqlite");
    symlinkSync(escaped,output);
    await expect(db.createVerifiedSnapshot(output)).rejects.toThrow("MEMORY_BACKUP_PATH_INVALID");
    expect(existsSync(escaped)).toBe(false);
    db.close();
  });

  it("does not adopt an unversioned database or a database with missing audit triggers",()=>{
    const {db,root,releaseRoot}=create();
    db.close();
    const unversioned=path.join(root,"state","unversioned.sqlite");
    const initial=new DatabaseSync(unversioned);
    initial.exec("CREATE TABLE unknown_secret (value TEXT NOT NULL)");
    initial.close();
    expect(()=>CentralMemoryStore.open(unversioned,releaseRoot))
      .toThrow("MEMORY_UNVERSIONED_DB");
    const after=new DatabaseSync(unversioned);
    const names=after.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as
      Array<{name:string}>;
    expect(names.map(x=>x.name)).toEqual(["unknown_secret"]);
    after.close();
    const knownPath=path.join(root,"state","central-memory.sqlite");
    const removed=new DatabaseSync(knownPath);
    removed.exec("DROP TRIGGER immutable_event_delete");
    removed.close();
    expect(()=>CentralMemoryStore.open(knownPath,releaseRoot))
      .toThrow("MEMORY_SCHEMA_MISMATCH");
  });

  it("fails closed for symlinks, release tree, and unknown schema versions", () => {
    const {db,databasePath,releaseRoot,root}=create();
    db.close();
    const unsafe=path.join(root,"state","redirect.sqlite");
    symlinkSync(databasePath,unsafe);
    expect(() => CentralMemoryStore.open(unsafe,releaseRoot)).toThrow("MEMORY_PATH_INVALID");
    expect(() => CentralMemoryStore.open(path.join(releaseRoot,"inside.sqlite"),releaseRoot))
      .toThrow("MEMORY_PATH_INSIDE_RELEASE");
    const sqlite=new DatabaseSync(databasePath);
    sqlite.prepare("UPDATE schema_version SET checksum=? WHERE version=1").run("bad");
    sqlite.close();
    expect(() => CentralMemoryStore.open(databasePath,releaseRoot))
      .toThrow("MEMORY_SCHEMA_MISMATCH");
  });

  it("exports a consistent, restorable snapshot with its exact digest", async () => {
    const {db,root,releaseRoot}=create();
    db.update(owner,mutation());
    const backupPath=path.join(root,"offload","snapshot.sqlite");
    const receipt=await db.createVerifiedSnapshot(backupPath);
    expect(receipt.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(receipt.bytes).toBeGreaterThan(0);
    expect(() => db.createVerifiedSnapshot(backupPath)).rejects.toThrow("MEMORY_BACKUP_PATH_INVALID");
    db.close();
    const restored=CentralMemoryStore.open(backupPath,releaseRoot);
    expect(restored.context(owner,repo).records).toMatchObject([{title:"Use official MCP",revision:1}]);
    restored.close();
  });

  it("preserves evidence history in append-only table", () => {
    const {db,databasePath}=create();
    db.update(owner,mutation());
    const external=new DatabaseSync(databasePath);
    expect(() => external.exec("DELETE FROM events")).toThrow("MEMORY_EVENT_IMMUTABLE");
    external.close();
    expect(db.history(owner,repo,"record:1")).toHaveLength(1);
    db.close();
  });
});
