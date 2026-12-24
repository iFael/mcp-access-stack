import {it} from "@jest/globals";
import assert from "node:assert/strict";
import {parseOracleSourceCommand,parseOracleSourceResult} from "@mcp-access-stack/update-control-contract";
const sha="a".repeat(40), repo=1379020190, workflowId=199, workflowPath=".github/workflows/ci.yml";
const valid={repositoryId:repo,headRepositoryId:repo,workflowId,workflowPath,runId:502,
  runNumber:2,runAttempt:1,headSha:sha,headBranch:"main",event:"push",status:"completed",
  conclusion:"success",inventoryCount:1,mainHead:sha};
it("accepts only fixed read command and complete canonical scoped proof",()=>{
  assert.deepEqual(parseOracleSourceCommand({method:"read_canonical_main_ci",arguments:{commitSha:sha}}),
    {method:"read_canonical_main_ci",arguments:{commitSha:sha}});
  for(const arg of [{commitSha:sha,repository:"other"},{commitSha:sha+"\n"},{commitSha:"bad"}])
    assert.throws(()=>parseOracleSourceCommand({method:"read_canonical_main_ci",arguments:arg}));
  assert.deepEqual(parseOracleSourceResult("read_canonical_main_ci",valid),valid);
  for(const diff of [{repositoryId:0},{headRepositoryId:1},{workflowPath:"fake/ci.yml"},{headBranch:"dev"},
    {event:"pull_request"},{status:"in_progress"},{conclusion:"failure"},{runAttempt:0},{runId:0},
    {inventoryCount:100},{mainHead:"b".repeat(40)},{name:"CI"},{headSha:sha+"\n"}])
    assert.throws(()=>parseOracleSourceResult("read_canonical_main_ci",{...valid,...diff}));
});
const rr={id:repo,full_name:"iFael/mcp-access-stack",default_branch:"main",fork:false};
const raw=(id:number,run_number:number)=>({id,run_number,run_attempt:1,workflow_id:workflowId,path:workflowPath,
  repository:rr,head_repository:rr,head_sha:sha,head_branch:"main",event:"push",status:"completed",conclusion:"success"});
it("uses fixed existing GETs and exhaustive inventory; rejects forks, homonyms, stale, drift and incomplete runs",async()=>{
  const {inspectCanonicalMainCi}=await import("../../../workspace-agent/src/release/github-canonical-main-ci.js");
  const make=()=> {
    let inventory=[raw(501,1),raw(502,2)], total=2, main=sha, latest=raw(502,2), workflow={id:workflowId,path:workflowPath,state:"active"};
    let invCalls=0, afterInventory:typeof inventory|undefined;
    const paths:unknown[]=[];
    const client={
      getRepository:async()=>rr,
      getMainRef:async()=>({ref:"refs/heads/main",object:{type:"commit",sha:main}}),
      readRepositoryResource:async(_o:string,_r:string,p:readonly(string|number)[],query:Record<string,string>)=>{
        paths.push(p);
        if(p.join("/") ==="actions/workflows/ci.yml")return workflow;
        if(p.join("/") ==="actions/workflows/ci.yml/runs"){
          assert.deepEqual(query,{branch:"main",event:"push",head_sha:sha,page:"1",per_page:"100"});
          invCalls++;
          return {total_count:total,workflow_runs:invCalls===2&&afterInventory?afterInventory:inventory};
        }
        assert.deepEqual(p,["actions","runs",502]); return latest;
      },
    };
    return {paths,run:()=>inspectCanonicalMainCi(client as never,"iFael","mcp-access-stack",sha),
      setTotal:(n:number)=>{total=n;},setMain:(s:string)=>{main=s;},
      changeInventory:(diff:object)=>{inventory=[raw(501,1),{...raw(502,2),...diff}];},
      changeDetail:(diff:object)=>{latest={...latest,...diff};},
      changeWorkflow:(diff:object)=>{workflow={...workflow,...diff};},
      drift:()=>{afterInventory=[raw(501,1),{...raw(502,2),run_attempt:2}];}};
  };
  assert.deepEqual(await make().run(),{...valid,inventoryCount:2});
  const mutations: Array<(fixture: ReturnType<typeof make>) => void> = [
    f=>f.setTotal(100),f=>f.setTotal(3),f=>f.setMain("b".repeat(40)),
    f=>f.changeInventory({head_repository:{...rr,id:77}}),f=>f.changeInventory({path:"fake/ci.yml"}),
    f=>f.changeInventory({status:"in_progress", conclusion:null}),f=>f.changeInventory({conclusion:"failure"}),
    f=>f.changeInventory({event:"pull_request"}),f=>f.changeInventory({workflow_id:123}),f=>f.changeInventory({id:501}),
    f=>f.changeInventory({run_number:1}),f=>f.changeDetail({run_attempt:2}),f=>f.changeDetail({head_repository:{...rr,id:88}}),
    f=>f.changeWorkflow({state:"disabled_manually"}),f=>f.drift(),
  ];
  for (const mutate of mutations) {
    const f=make();mutate(f);await assert.rejects(f.run());
  }
});

it("real private HMAC read wire binds canonical SHA and fails closed on old provider or altered response",async()=>{
  const {OracleRemoteSourceReadPort}=await import("../../src/oracle-remote-source-read-port.js");
  const {verifyOracleSourceRequest}=await import("../../../update-control-worker/src/oracle-source-auth.js");
  const {createOracleReleaseGitHubReadPort}=await import("../../../workspace-agent/src/release/oracle-github-read-port.js");
  const key="d".repeat(64);
  const config={workspaceId:"mcp-access-stack",owner:"iFael",repository:"mcp-access-stack",ownerScope:"trusted:fixture"} as const;
  let unavailable=false, responseSha=sha, requests=0;
  const provider=createOracleReleaseGitHubReadPort({
    releaseReadGitHubMainHead:async()=>sha,
    githubGetCommitChecks:async()=>{throw new Error("not invoked");},
    releaseReadCanonicalMainCi:async(input,source,context)=>{
      assert.equal(input.owner,config.owner);assert.equal(input.repository,config.repository);
      assert.equal(context?.ownerScope,config.ownerScope);assert.equal(source,sha);
      return {...valid,headSha:responseSha,mainHead:responseSha} as never;
    },
  },config);
  const remote=new OracleRemoteSourceReadPort({
    endpoint:"https://fixture.workers.dev/_internal/oracle-source-read",key:async()=>key,
    fetchImpl:async(url,init)=>{
      requests++;
      assert.equal(init?.redirect,"error");
      const request=new Request(url,init);
      const verified=await verifyOracleSourceRequest(request,key);
      assert.deepEqual(verified,{method:"read_canonical_main_ci",arguments:{commitSha:sha}});
      if(unavailable)return new Response(null,{status:503});
      const proof=await provider.readCanonicalMainCi(sha);
      return Response.json({result:proof});
    },
  });
  assert.deepEqual(await remote.readCanonicalMainCi(sha),valid);
  unavailable=true;await assert.rejects(remote.readCanonicalMainCi(sha),/UNVERIFIED/);
  unavailable=false;responseSha="b".repeat(40);await assert.rejects(remote.readCanonicalMainCi(sha),/SHA_MISMATCH/);
  await assert.rejects(remote.readCanonicalMainCi(sha+"\n"),/SHA_INVALID/);
  assert.equal(requests,3);
});

it("uses one private identity per canonical inventory and refuses fallback, redirects or widening", async () => {
  const { GitHubHttpClient } = await import("../../../workspace-agent/src/source-control/github-http-client.js");
  let resolutions = 0;
  let requests = 0;
  let unavailable = false;
  let wrongSource = false;
  const client = new GitHubHttpClient({
    credentialProvider: {
      getCredential: async () => {
        resolutions++;
        if (unavailable) throw new Error("read denied");
        return { source: wrongSource ? "account-provisioning" : "gh-cli-user", token: "fixture-" + resolutions };
      },
    },
    fetchImpl: async (input, init) => {
      requests++;
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "error");
      assert.equal(init?.cache, "no-store");
      assert.equal(init?.body, undefined);
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-" + Math.ceil(requests / 9));
      const url = new URL(String(input));
      assert.equal(url.origin, "https://api.github.com");
      const root = "/repos/iFael/mcp-access-stack";
      switch (url.pathname) {
        case root: return Response.json(rr);
        case root + "/git/ref/heads/main": return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha } });
        case root + "/actions/workflows/ci.yml": return Response.json({ id: workflowId, path: workflowPath, state: "active" });
        case root + "/actions/workflows/ci.yml/runs": {
          assert.deepEqual(Object.fromEntries(url.searchParams), {
            branch: "main", event: "push", head_sha: sha, page: "1", per_page: "100",
          });
          return Response.json({ total_count: 1, workflow_runs: [raw(502, 2)] });
        }
        case root + "/actions/runs/502": return Response.json(raw(502, 2));
        default: throw new Error("unexpected canonical read");
      }
    },
  });
  const read = () => client.readCanonicalMainCi("iFael", "mcp-access-stack", sha);
  await assert.rejects(client.readCanonicalMainCi("other", "mcp-access-stack", sha));
  assert.equal(resolutions, 0);
  assert.deepEqual(await read(), valid);
  assert.equal(resolutions, 1);
  assert.deepEqual(await read(), valid);
  assert.equal(resolutions, 2);
  assert.equal(requests, 18);
  unavailable = true;
  await assert.rejects(read());
  unavailable = false;
  wrongSource = true;
  await assert.rejects(read());
  assert.equal(resolutions, 4);
  assert.equal(requests, 18);
});

it("bounds one provider read across lookup and response, releases its slot and drops late replies", async () => {
  const { EventEmitter } = await import("node:events");
  const { OracleSourceProviderConnector } = await import("../../../mcp-gateway/src/edge/oracle-source-provider.js");
  const { createOracleReleaseGitHubReadPort } = await import("../../../workspace-agent/src/release/oracle-github-read-port.js");
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1, terminate() {}, close() { this.readyState = 3; },
    send(frame: string) { replies.push(JSON.parse(frame) as { outcome: string }); },
  });
  const replies: { outcome: string }[] = [];
  const controller = new AbortController();
  const deadlines: AbortController[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const delayed = Promise.withResolvers<typeof valid>();
  const host = createOracleReleaseGitHubReadPort({
    releaseReadGitHubMainHead: async () => sha,
    githubGetCommitChecks: async () => { throw new Error("not expected"); },
    releaseReadCanonicalMainCi: async (_input, _sha, context) => {
      signals.push(context?.signal);
      return (signals.length === 2 ? valid : await delayed.promise) as never;
    },
  }, {workspaceId:"mcp-access-stack",owner:"iFael",repository:"mcp-access-stack",ownerScope:"trusted:fixture"});
  const provider = new OracleSourceProviderConnector({
    url: new URL("wss://fixture.workers.dev/_internal/oracle-source-provider"),
    token: "synthetic-only".repeat(3), port: host,
  }, { socketFactory: () => socket as never });
  const task = provider.run(controller.signal);
  const timeout = AbortSignal.timeout;
  const emit = () => socket.emit("message", Buffer.from(JSON.stringify({
    version: 1, type: "request", method: "read_canonical_main_ci", arguments: { commitSha: sha },
    requestId: "11111111-2222-4333-8444-555555555555",
  })), false);
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  try {
    AbortSignal.timeout = (ms: number) => {
      assert.equal(ms, 10_000);
      const timer = new AbortController();
      deadlines.push(timer);
      return timer.signal;
    };
    emit(); await flush();
    assert.equal(signals[0]?.aborted, false);
    deadlines[0]!.abort(); await flush();
    assert.equal(signals[0]?.aborted, true);
    assert.deepEqual(replies.map(x => x.outcome), ["error"]);
    emit(); await flush();
    assert.deepEqual(replies.map(x => x.outcome), ["error", "success"]);
    emit(); await flush();
    controller.abort(); await task;
    assert.equal(signals[2]?.aborted, true);
    delayed.resolve(valid); await flush();
    assert.equal(replies.length, 2);
  } finally {
    AbortSignal.timeout = timeout;
    delayed.resolve(valid);
    controller.abort();
    await task;
  }
});
