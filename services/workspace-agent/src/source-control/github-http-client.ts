import { inspectCanonicalMainCi } from "../release/github-canonical-main-ci.js";
import {
  abortSignalError,
  AppError,
  githubRepositoryFullNameSchema,
  isOracleOnlyReleaseTag,
  validVm2WorkflowRollout,
  type MutationReceiptStore,
  type OperationContext,
} from "@vs-code-gpt/shared";
import { recoveryPurpose, type bindScopedInstallation, type GitHubCredential, type GitHubCredentialProvider } from "./github-credential-provider.js";
import { assertPreservation, preservationDecision, preservationIdentity, requireReceipt, requireRunSource,
  stageWorkflow, withinPreservationDeadline, workflowInputs, type PreservationContext } from "./github-preservation.js";
import type { GitHubReleaseWorkflowInput } from "./github-release-workflow-operation.js";
import { commitPurpose, commitRepo, commitRepoId, gitId, object, requireCommit, type CommitPlan, type TreeChange } from "./commit-branch-plan.js";

const GITHUB_API_BASE_URL = "https://api.github.com";
const GITHUB_ACCEPT = "application/vnd.github+json";
const GITHUB_API_VERSION = "2022-11-28";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const RULES_PLAN_UNAVAILABLE_MESSAGE = "Upgrade to GitHub Pro or make this repository public to enable this feature.";
const RULES_PLAN_UNAVAILABLE = Symbol("rules-plan-unavailable");

export function parseGitHubRepositoryOrigin(origin: string): string | undefined {
  const value = origin.trim();
  if (value.length === 0 || value.includes("?") || value.includes("#")) {
    return undefined;
  }

  const scp = /^git@github\.com:([^/]+)\/([^/]+)$/iu.exec(value);
  if (scp !== null) {
    return parseGitHubOwnerRepository(scp[1], scp[2]);
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "ssh:") ||
    parsed.hostname.toLocaleLowerCase("en-US") !== "github.com" ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return undefined;
  }
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length !== 2) return undefined;
  return parseGitHubOwnerRepository(segments[0], segments[1]);
}

function parseGitHubOwnerRepository(
  owner: string | undefined,
  rawRepository: string | undefined,
): string | undefined {
  if (owner === undefined || rawRepository === undefined) return undefined;
  const repository = rawRepository.toLocaleLowerCase("en-US").endsWith(".git")
    ? rawRepository.slice(0, -4)
    : rawRepository;
  const fullName = `${owner}/${repository}`;
  return githubRepositoryFullNameSchema.safeParse(fullName).success ? fullName : undefined;
}

export interface GitHubBranchProtection {
  exists: boolean;
  protected: boolean;
  rulesUnavailableOnPlan?: true;
}

export interface GitHubCurrentUserRecord {
  login: string;
}

export interface GitHubRepositoryRecord {
  owner: { login: string };
  name: string;
  full_name: string;
  default_branch: string;
  visibility: string;
  private?: boolean;
  fork?: boolean;
  html_url: string;
}

export interface GitHubCheckRunRecord {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  details_url?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
}

export interface GitHubCheckRunsRecord {
  total_count: number;
  check_runs: GitHubCheckRunRecord[];
}

export interface GitHubPullRequestRecord {
  number: number;
  state: string;
  title: string;
  html_url: string;
  head: { sha: string };
  base: { sha: string };
  merged: boolean;
  merge_commit_sha?: string | null;
  node_id?: string;
  draft?: boolean;
}

export interface GitHubMergeRecord {
  sha: string;
  merged: boolean;
  message: string;
}

export interface GitHubCreateRepositoryRequest {
  name: string;
  private: boolean;
  visibility?: "private" | "public" | "internal";
  description?: string;
}

export interface GitHubCreatePullRequestRequest {
  title: string;
  head: string;
  base: string;
  body?: string;
  draft: boolean;
}

export interface GitHubMergePullRequestRequest {
  sha: string;
  merge_method: "merge" | "squash" | "rebase";
}

export interface GitHubWorkflowRunRecord {
  id: number;
  workflow_id: number;
  name: string;
  display_title: string;
  head_sha: string;
  head_branch?: string | null;
  event: string;
  status: string;
  conclusion: string | null;
  run_attempt: number;
}
export interface GitHubWorkflowRunsRecord {
  total_count: number;
  workflow_runs: GitHubWorkflowRunRecord[];
}
export interface GitHubPublicReleaseAssetRecord {
  id:number;
  name:string;
  size:number;
  digest:string|null;
  state:string;
}
export interface GitHubPublicReleaseRecord {
  tag_name:string;
  draft:boolean;
  published_at:string|null;
  assets:GitHubPublicReleaseAssetRecord[];
}
export interface GitHubWorkflowRunDetail extends GitHubWorkflowRunRecord {
  path:string;
  head_branch:string|null;
}
export interface GitHubRefRecord {
  ref: string;
  object: { sha: string; type: string };
}

/** Workflow dispatch uses the existing authenticated GitHub client without
 * changing the established repository/PR adapter interface. */
export interface GitHubWorkflowApiClient {
  readCanonicalMainCi?(owner: string, repository: string, commitSha: string,
    context?: OperationContext): ReturnType<typeof inspectCanonicalMainCi>;
  getMainRef(owner: string, repository: string, context?: OperationContext): Promise<GitHubRefRecord>;
  getTagRef?(owner: string, repository: string, tag: string, context?: OperationContext): Promise<GitHubRefRecord>;
  getWorkflowRuns(owner: string, repository: string, workflow: string,
    headSha: string, context?: OperationContext): Promise<GitHubWorkflowRunsRecord>;
  getTagPushRuns?(owner: string, repository: string, headSha: string,
    context?: OperationContext): Promise<GitHubWorkflowRunsRecord>;
  getWorkflowRun?(owner:string,repository:string,runId:number,
    context?:OperationContext):Promise<GitHubWorkflowRunDetail>;
  rerunFailedJobs?(owner: string, repository: string, runId: number, context?: OperationContext): Promise<void>;
  getReleaseByTag?(owner:string,repository:string,tag:string,
    context?:OperationContext):Promise<GitHubPublicReleaseRecord>;
  getReleaseAssetChecksum?(owner:string,repository:string,assetId:number,
    context?:OperationContext):Promise<string>;
  dispatchWorkflow(owner: string, repository: string, workflow: string,
    expectedSha: string, inputs: Record<string, string>,
    context?: OperationContext): Promise<void>;
}

export interface GitHubApiClient {
  getCurrentUser(context?: OperationContext): Promise<GitHubCurrentUserRecord>;
  getRepository(
    owner: string,
    repository: string,
    context?: OperationContext,
  ): Promise<GitHubRepositoryRecord>;
  getCommitCheckRuns(
    owner: string,
    repository: string,
    commitSha: string,
    context?: OperationContext,
  ): Promise<GitHubCheckRunsRecord>;
  createUserRepository(
    request: GitHubCreateRepositoryRequest,
    context?: OperationContext,
  ): Promise<GitHubRepositoryRecord>;
  createOrganizationRepository(
    owner: string,
    request: GitHubCreateRepositoryRequest,
    context?: OperationContext,
  ): Promise<GitHubRepositoryRecord>;
  getPullRequest(
    owner: string,
    repository: string,
    pullNumber: number,
    context?: OperationContext,
  ): Promise<GitHubPullRequestRecord>;
  getPullRequestMergeState?(owner: string, repository: string, pullNumber: number, context?: OperationContext): Promise<unknown>;
  findPullRequests(
    owner: string,
    repository: string,
    head: string,
    base: string,
    context?: OperationContext,
  ): Promise<GitHubPullRequestRecord[]>;
  createPullRequest(
    owner: string,
    repository: string,
    request: GitHubCreatePullRequestRequest,
    context?: OperationContext,
  ): Promise<GitHubPullRequestRecord>;
  closePullRequest(
    owner: string,
    repository: string,
    pullNumber: number,
    context?: OperationContext,
  ): Promise<GitHubPullRequestRecord>;
  markPullRequestReadyForReview(nodeId: string, pullNumber: number, context?: OperationContext): Promise<void>;
  mergePullRequest(
    owner: string,
    repository: string,
    pullNumber: number,
    request: GitHubMergePullRequestRequest,
    context?: OperationContext,
  ): Promise<GitHubMergeRecord>;
  /** GET /repos/{owner}/{repository}/{resource}; the resource is built from typed input only. */
  readRepositoryResource?(
    owner: string,
    repository: string,
    resource: readonly (string | number)[],
    query: Readonly<Record<string, string>>,
    context?: OperationContext,
  ): Promise<unknown>;
  /** POST /repos/{owner}/{repository}/{resource} with a JSON body built from typed input. */
  createRepositoryResource?(
    owner: string,
    repository: string,
    resource: readonly (string | number)[],
    body: object,
    context?: OperationContext,
  ): Promise<unknown>;
  getJobLogTail?(
    owner: string,
    repository: string,
    jobId: number,
    tailBytes: number,
    context?: OperationContext,
  ): Promise<{ text: string; truncated: boolean }>;
}

export interface GitHubHttpClientOptions {
  credentialProvider: GitHubCredentialProvider;
  fetchImpl?: typeof fetch;
}

type UserSource = "gh-cli-user" | "git-credential-user";
interface UserScopeEvidence {
  login: "iFael" | null;
  source: UserSource | null;
  repository: "iFael/mcp-access-stack" | null;
  scopes: readonly ("repo" | "workflow")[] | null;
  push: boolean | null;
}

function observedScopes(raw: string | null): UserScopeEvidence["scopes"] {
  if (!raw || raw.length > 4096) return null;
  const values = raw.split(",").map(value => value.trim());
  if (values.some(value => !/^[a-z][a-z0-9:_-]*$/u.test(value)) ||
      new Set(values).size !== values.length) return null;
  return (["repo", "workflow"] as const).filter(scope => values.includes(scope));
}

export class GitHubHttpClient implements GitHubApiClient {
  readonly #credentialProvider: GitHubCredentialProvider;
  readonly #fetchImpl: typeof fetch;

  constructor(options: GitHubHttpClientOptions) {
    this.#credentialProvider = options.credentialProvider;
    this.#fetchImpl = options.fetchImpl ?? fetch;
  }

  /** One authorized identity per bounded inventory. Never share a resolution
   * across calls or return a credential-bearing handle to the caller. */
  readCanonicalMainCi(owner: string, repository: string, commitSha: string,
    context?: OperationContext): ReturnType<typeof inspectCanonicalMainCi> {
    let identity: Promise<GitHubCredential> | undefined;
    const client = new GitHubHttpClient({
      credentialProvider: {
        getCredential: () => identity ??= this.#credentialProvider.getCredential(context).then(({ source, token }) => {
          if ((source !== "gh-cli-user" && source !== "git-credential-user") || !token?.trim()) {
            throw new AppError("AUTHENTICATION_FAILED", "Canonical CI reader identity unavailable.");
          }
          return Object.freeze({ source, token });
        }),
      },
      fetchImpl: (url, init) => this.#fetchImpl(url, { ...init, redirect: "error", cache: "no-store" }),
    });
    return inspectCanonicalMainCi({
      getMainRef: client.getMainRef.bind(client),
      getRepository: client.getRepository.bind(client),
      readRepositoryResource: client.readRepositoryResource.bind(client),
    }, owner, repository, commitSha, context);
  }

  // Host-only, opt-in read handle. Construction performs no I/O. Each read
  // must be independently requested. No bearer, writable client or approval
  // escapes this scope. Evidence never authorizes a later provider lookup.
  beginUserScopeObservation(context: OperationContext) {
    const cancel = new AbortController();
    const signal = AbortSignal.any([AbortSignal.timeout(30_000), cancel.signal]);
    const active = { ...context, signal: context.signal ? AbortSignal.any([signal, context.signal]) : signal };
    const unknown: UserScopeEvidence = { login: null, source: null, repository: null, scopes: null, push: null };
    let pinned: GitHubCredential | undefined;
    let user: UserScopeEvidence | undefined;
    let started = false;
    const clear = () => { pinned = undefined; user = undefined; };
    const close = () => cancel.abort();
    active.signal.addEventListener("abort", clear, { once: true });
    return Object.freeze({
      close,
      getCurrentUser: async (): Promise<UserScopeEvidence> => {
        if (started || active.signal.aborted) return { ...unknown };
        started = true;
        try {
          const { source, token } = await this.#credentialProvider.getCredential(active);
          if (active.signal.aborted || !token?.trim() ||
              (source !== "gh-cli-user" && source !== "git-credential-user")) return { ...unknown };
          const identity = Object.freeze({ source, token });
          let scopes: UserScopeEvidence["scopes"] = null;
          const result = await performGitHubRequest<GitHubCurrentUserRecord>(
            { getCredential: async () => identity }, this.#fetchImpl, {
              method: "GET", path: "/user", mutation: false, expectedStatus: 200,
              observeUserScopes: raw => { scopes = observedScopes(raw); },
            }, active);
          if (active.signal.aborted || result.login !== "iFael") return { ...unknown };
          const evidence = { ...unknown, source, login: result.login, scopes } as const;
          if (scopes) {
            pinned = identity;
            user = Object.freeze({ ...evidence, scopes: Object.freeze(scopes) });
          }
          return evidence;
        } catch { return { ...unknown }; }
      },
      getRepository: async (): Promise<UserScopeEvidence> => {
        const identity = pinned;
        const evidence = user;
        clear();
        if (!identity || !evidence || active.signal.aborted) return { ...unknown };
        let consistent = false;
        try {
          const repo = await performGitHubRequest<GitHubRepositoryRecord & { permissions?: { push?: boolean } }>(
            { getCredential: async () => identity }, this.#fetchImpl, {
              method: "GET", path: "/repos/iFael/mcp-access-stack", mutation: false,
              expectedStatus: 200,
              observeUserScopes: raw => {
                const current = observedScopes(raw);
                consistent = current !== null && current.join(",") === evidence.scopes?.join(",");
              },
            }, active);
          if (!consistent || active.signal.aborted || repo.full_name !== "iFael/mcp-access-stack" ||
              repo.owner?.login !== "iFael" || repo.fork !== false || typeof repo.permissions?.push !== "boolean")
            return { ...unknown };
          return { ...evidence, repository: repo.full_name, push: repo.permissions.push };
        } catch { return { ...unknown }; }
      },
    });
  }

  getCurrentUser(context?: OperationContext): Promise<GitHubCurrentUserRecord> {
    return performGitHubRequest<GitHubCurrentUserRecord>(
      this.#credentialProvider,
      this.#fetchImpl,
      { method: "GET", path: "/user", mutation: false },
      context,
    );
  }

  getRepository(
    owner: string,
    repository: string,
    context?: OperationContext,
  ): Promise<GitHubRepositoryRecord> {
    return performGitHubRequest<GitHubRepositoryRecord>(
      this.#credentialProvider,
      this.#fetchImpl,
      {
        method: "GET",
        path: `/repos/${segment(owner)}/${segment(repository)}`,
        mutation: false,
      },
      context,
    );
  }

  getCommitCheckRuns(
    owner: string,
    repository: string,
    commitSha: string,
    context?: OperationContext,
  ): Promise<GitHubCheckRunsRecord> {
    return performGitHubRequest<GitHubCheckRunsRecord>(
      this.#credentialProvider,
      this.#fetchImpl,
      {
        method: "GET",
        path: `/repos/${segment(owner)}/${segment(repository)}/commits/${segment(commitSha)}/check-runs?per_page=100`,
        mutation: false,
      },
      context,
    );
  }

  getMainRef(owner: string, repository: string, context?: OperationContext): Promise<GitHubRefRecord> {
    return performGitHubRequest<GitHubRefRecord>(this.#credentialProvider, this.#fetchImpl, {
      method: "GET", path: `/repos/${segment(owner)}/${segment(repository)}/git/ref/heads/main`,
      mutation: false,
    }, context);
  }

  getTagRef(owner:string,repository:string,tag:string,context?:OperationContext):Promise<GitHubRefRecord>{
    return performGitHubRequest<GitHubRefRecord>(this.#credentialProvider,this.#fetchImpl,{
      method:"GET",path:`/repos/${segment(owner)}/${segment(repository)}/git/ref/tags/${segment(tag)}`,
      mutation:false,
    },context);
  }

  getWorkflowRuns(owner: string, repository: string, workflow: string,
    headSha: string, context?: OperationContext): Promise<GitHubWorkflowRunsRecord> {
    return performGitHubRequest<GitHubWorkflowRunsRecord>(this.#credentialProvider, this.#fetchImpl, {
      method: "GET",
      path: `/repos/${segment(owner)}/${segment(repository)}/actions/workflows/${segment(workflow)}/runs?event=workflow_dispatch&branch=main&head_sha=${segment(headSha)}&per_page=100`,
      mutation: false,
    }, context);
  }

  getTagPushRuns(owner:string,repository:string,headSha:string,
    context?:OperationContext):Promise<GitHubWorkflowRunsRecord> {
    return performGitHubRequest<GitHubWorkflowRunsRecord>(this.#credentialProvider,this.#fetchImpl,{
      method:"GET",
      path:`/repos/${segment(owner)}/${segment(repository)}/actions/workflows/release.yml/runs?event=push&head_sha=${segment(headSha)}&per_page=100`,
      mutation:false,
    },context);
  }

  getWorkflowRun(owner:string,repository:string,runId:number,
    context?:OperationContext):Promise<GitHubWorkflowRunDetail>{
    return performGitHubRequest<GitHubWorkflowRunDetail>(this.#credentialProvider,this.#fetchImpl,{
      method:"GET",
      path:`/repos/${segment(owner)}/${segment(repository)}/actions/runs/${positiveInteger(runId)}`,
      mutation:false,
    },context);
  }

  async rerunFailedJobs(owner: string, repository: string, runId: number, context?: OperationContext): Promise<void> {
    await performGitHubRequest<unknown>(this.#credentialProvider, this.#fetchImpl, {
      method: "POST",
      path: `/repos/${segment(owner)}/${segment(repository)}/actions/runs/${positiveInteger(runId)}/rerun-failed-jobs`,
      mutation: true,
      expectedStatus: 201,
    }, context);
  }

  getReleaseByTag(owner:string,repository:string,tag:string,
    context?:OperationContext):Promise<GitHubPublicReleaseRecord>{
    if(!/^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/u.test(tag) || tag.length>128)
      throw new AppError("INVALID_ARGUMENT","Invalid release tag.");
    return performGitHubRequest<GitHubPublicReleaseRecord>(
      this.#credentialProvider,this.#fetchImpl,{
        method:"GET",path:`/repos/${segment(owner)}/${segment(repository)}/releases/tags/${segment(tag)}`,
        mutation:false,
      },context);
  }

  async getReleaseAssetChecksum(owner:string,repository:string,assetId:number,
    context?:OperationContext):Promise<string>{
    const maxBytes=512;
    const signal=context?.signal;
    if(signal?.aborted)throw abortSignalError(signal,"GitHub request was cancelled.");
    const credential=await this.#credentialProvider.getCredential(context);
    if(signal?.aborted)throw abortSignalError(signal,"GitHub request was cancelled.");
    const path=`/repos/${segment(owner)}/${segment(repository)}/releases/assets/${positiveInteger(assetId)}`;
    let response:Response;
    try{
      response=await this.#fetchImpl(GITHUB_API_BASE_URL+path,{
        method:"GET",redirect:"manual",cache:"no-store",
        headers:{Accept:"application/octet-stream",
          "X-GitHub-Api-Version":GITHUB_API_VERSION,
          Authorization:`Bearer ${credential.token}`},
        ...(signal===undefined?{}:{signal}),
      });
      if(response.status===302){
        const location=response.headers.get("location");
        await discardBody(response);
        if(!location || location.length>8192)throw new Error("untrusted asset redirect");
        const url=new URL(location);
        if(url.protocol!=="https:" || url.hostname!=="release-assets.githubusercontent.com" ||
          url.username || url.password || (url.port!==""&&url.port!=="443") || url.hash)
          throw new Error("untrusted asset redirect");
        // Signed GitHub asset URLs require NO Authorization header.
        // Never forward the GitHub bearer token across origins.
        response=await this.#fetchImpl(url.href,{method:"GET",
          redirect:"error",cache:"no-store",
          ...(signal===undefined?{}:{signal})});
      }
      if(response.status!==200){
        await discardBody(response);
        throw new Error("asset unavailable");
      }
      if(response.headers.get("content-length") &&
        Number(response.headers.get("content-length"))>maxBytes)
        throw new Error("asset too large");
      if(!response.body)throw new Error("asset response empty");
      const reader=response.body.getReader();let total=0;
      const chunks:Uint8Array[]=[];
      try{
        while(true){
          const chunk=await reader.read();
          if(chunk.done)break;
          total+=chunk.value.byteLength;
          if(total>maxBytes){await reader.cancel();throw new Error("asset too large");}
          chunks.push(chunk.value);
        }
      }finally{reader.releaseLock();}
      const all=new Uint8Array(total);let offset=0;
      for(const chunk of chunks){all.set(chunk,offset);offset+=chunk.byteLength;}
      if(total<1)throw new Error("asset empty");
      return new TextDecoder("utf8",{fatal:true}).decode(all);
    }catch{
      if(signal?.aborted)throw abortSignalError(signal,"GitHub request was cancelled.");
      throw unavailableError(false);
    }
  }

  async dispatchWorkflow(owner: string, repository: string, workflow: string,
    expectedSha: string, inputs: Record<string, string>, context?: OperationContext): Promise<void> {
    if (!["edge-f09-guarded-rollout.yml","release-tag-bootstrap.yml","release.yml",
      "edge-cas-candidate-stage.yml","edge-catalog-activate.yml","edge-catalog-recover-prepare.yml",
      "companion-only-distribution.yml","oracle-linux-only-distribution.yml","cloudflare-version-inventory.yml","github-credential-qualification.yml"].includes(workflow)) {
      throw new AppError("INVALID_ARGUMENT", "Workflow dispatch is not allowlisted.");
    }
    if (workflow === "github-credential-qualification.yml" && (owner !== "iFael" || repository !== "mcp-access-stack")) {
      throw new AppError("INVALID_ARGUMENT", "Credential qualification repository is not allowlisted.");
    }
    const oracleTag = isOracleOnlyReleaseTag(inputs.tag ?? "");
    const canonical = owner === "iFael" && repository === "mcp-access-stack";
    if ((workflow === "oracle-linux-only-distribution.yml" && (!canonical || !oracleTag)) ||
        (workflow === "release-tag-bootstrap.yml" && (inputs.tag ?? "").includes("-oracle.") && (!canonical || !oracleTag))) {
      throw new AppError("INVALID_ARGUMENT", "Oracle-only distribution identity is not allowlisted.");
    }
    const vm2Rollout = {
      workspaceId: canonical ? "mcp-access-stack" : "",
      owner, repository, workflow, vm2RolloutLane: inputs.vm2_rollout_lane,
      vm2NativeRotation: inputs.vm2_native_rotation === "true" ? true : inputs.vm2_native_rotation,
      vm2AcquireOnly: inputs.vm2_acquire_only === "true" ? true : inputs.vm2_acquire_only,
      expectedActiveDeploymentId: inputs.expected_active_deployment_id,
      expectedActiveVersionId: inputs.expected_active_version_id,
      expectedContractRevision: inputs.expected_contract_revision,
      stageRunId: inputs.stage_run_id === undefined ? undefined : Number(inputs.stage_run_id),
    };
    if ((vm2Rollout.vm2RolloutLane !== undefined || vm2Rollout.vm2NativeRotation !== undefined || vm2Rollout.vm2AcquireOnly !== undefined) &&
        (!validVm2WorkflowRollout(vm2Rollout) ||
        (!/^[0-9a-f]{40}(?![\s\S])/u.test(expectedSha) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u.test(inputs.operation_id ?? "") ||
          (workflow === "edge-catalog-activate.yml" && !/^[1-9][0-9]{0,14}(?![\s\S])/u.test(inputs.stage_run_id ?? ""))))) {
      throw new AppError("INVALID_ARGUMENT", "Guarded VM2 workflow inputs are not allowlisted.");
    }
    const vm2Inputs = vm2Rollout.vm2RolloutLane === undefined ? {} : {
      vm2_rollout_lane: inputs.vm2_rollout_lane,
      expected_active_deployment_id: inputs.expected_active_deployment_id,
      expected_active_version_id: inputs.expected_active_version_id,
      ...(inputs.vm2_native_rotation === undefined ? {} : {vm2_native_rotation:true}),
      ...(inputs.vm2_acquire_only === undefined ? {} : {vm2_acquire_only:true}),
      ...(inputs.expected_contract_revision === undefined ? {} : {expected_contract_revision:inputs.expected_contract_revision}),
    };
    const requestInputs = workflow === "oracle-linux-only-distribution.yml"
      ? {operation_id: inputs.operation_id ?? "",tag: inputs.tag ?? "",expected_sha: expectedSha,ci_run_id: inputs.ci_run_id ?? ""}
      : workflow === "release-tag-bootstrap.yml"
      ? {operation_id: inputs.operation_id ?? "",tag: inputs.tag ?? "",expected_sha: expectedSha}
      : workflow === "release.yml"
        ? {operation_id: inputs.operation_id ?? "",tag: inputs.tag ?? "",expected_main_sha: expectedSha,release_mode: "build_publish"}
        : workflow === "edge-catalog-activate.yml"
          // The Cloudflare pins are left empty: the workflow takes them from the stage run.
          ? {operation_id: inputs.operation_id ?? "",expected_main_sha: expectedSha,stage_run_id: inputs.stage_run_id ?? "",...vm2Inputs}
          : workflow === "companion-only-distribution.yml"
            ? {operation_id: inputs.operation_id ?? "",expected_sha: expectedSha,ci_run_id: inputs.ci_run_id ?? ""}
            : {operation_id: inputs.operation_id ?? "",expected_main_sha: expectedSha,...vm2Inputs};
    await performGitHubRequest<unknown>(this.#credentialProvider, this.#fetchImpl, {
      method: "POST",
      path: `/repos/${segment(owner)}/${segment(repository)}/actions/workflows/${segment(workflow)}/dispatches`,
      body: { ref: "main", inputs: requestInputs },
      mutation: true,
    }, context);
  }

  createUserRepository(
    request: GitHubCreateRepositoryRequest,
    context?: OperationContext,
  ): Promise<GitHubRepositoryRecord> {
    return performGitHubRequest<GitHubRepositoryRecord>(
      this.#credentialProvider,
      this.#fetchImpl,
      { method: "POST", path: "/user/repos", body: request, mutation: true },
      context,
    );
  }

  createOrganizationRepository(
    owner: string,
    request: GitHubCreateRepositoryRequest,
    context?: OperationContext,
  ): Promise<GitHubRepositoryRecord> {
    return performGitHubRequest<GitHubRepositoryRecord>(
      this.#credentialProvider,
      this.#fetchImpl,
      {
        method: "POST",
        path: `/orgs/${segment(owner)}/repos`,
        body: request,
        mutation: true,
      },
      context,
    );
  }

  getPullRequest(
    owner: string,
    repository: string,
    pullNumber: number,
    context?: OperationContext,
  ): Promise<GitHubPullRequestRecord> {
    return performGitHubRequest<GitHubPullRequestRecord>(
      this.#credentialProvider,
      this.#fetchImpl,
      {
        method: "GET",
        path: `/repos/${segment(owner)}/${segment(repository)}/pulls/${positiveInteger(pullNumber)}`,
        mutation: false,
      },
      context,
    );
  }

  findPullRequests(
    owner: string,
    repository: string,
    head: string,
    base: string,
    context?: OperationContext,
  ): Promise<GitHubPullRequestRecord[]> {
    const query = new URLSearchParams([
      ["state", "open"],
      ["head", head],
      ["base", base],
    ]);
    return performGitHubRequest<GitHubPullRequestRecord[]>(
      this.#credentialProvider,
      this.#fetchImpl,
      {
        method: "GET",
        path: `/repos/${segment(owner)}/${segment(repository)}/pulls?${query.toString()}`,
        mutation: false,
      },
      context,
    );
  }

  createPullRequest(
    owner: string,
    repository: string,
    request: GitHubCreatePullRequestRequest,
    context?: OperationContext,
  ): Promise<GitHubPullRequestRecord> {
    return performGitHubRequest<GitHubPullRequestRecord>(
      this.#credentialProvider,
      this.#fetchImpl,
      {
        method: "POST",
        path: `/repos/${segment(owner)}/${segment(repository)}/pulls`,
        body: request,
        mutation: true,
      },
      context,
    );
  }

  closePullRequest(
    owner: string,
    repository: string,
    pullNumber: number,
    context?: OperationContext,
  ): Promise<GitHubPullRequestRecord> {
    return performGitHubRequest<GitHubPullRequestRecord>(
      this.#credentialProvider,
      this.#fetchImpl,
      {
        method: "PATCH",
        path: `/repos/${segment(owner)}/${segment(repository)}/pulls/${positiveInteger(pullNumber)}`,
        body: { state: "closed" },
        mutation: true,
      },
      context,
    );
  }

  async getPullRequestMergeState(owner: string, repository: string, pullNumber: number,
    context?: OperationContext): Promise<unknown> {
    const raw = await performGitHubRequest<unknown>(this.#credentialProvider, this.#fetchImpl, {
      method: "POST", path: "/graphql", mutation: false,
      body: {
        query: "query($owner: String!, $repository: String!, $number: Int!) { repository(owner: $owner, name: $repository) { pullRequest(number: $number) { number state isDraft headRefOid baseRefOid baseRef { name target { oid } } headRef { name target { oid } } mergeable mergeStateStatus reviewDecision } } }",
        variables: { owner, repository, number: Number(positiveInteger(pullNumber)) },
      },
    }, context);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw unavailableError(false);
    const response = raw as Record<string, unknown>;
    if (Array.isArray(response.errors) && response.errors.length > 0)
      throw new AppError("INVALID_ARGUMENT", "GitHub pull request merge state unavailable.");
    const data = response.data as { repository?: { pullRequest?: unknown } } | undefined;
    return data?.repository?.pullRequest;
  }

  async markPullRequestReadyForReview(
    nodeId: string,
    pullNumber: number,
    context?: OperationContext,
  ): Promise<void> {
    // Only GitHub GraphQL supports converting an existing draft PR to ready.
    const raw = await performGitHubRequest<unknown>(
      this.#credentialProvider, this.#fetchImpl,
      {
        method: "POST",
        path: "/graphql",
        body: {
          query: "mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { id number isDraft } } }",
          variables: { id: nodeId },
        },
        mutation: true,
      }, context,
    );
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw unavailableError(true);
    }
    const response = raw as Record<string, unknown>;
    if (Array.isArray(response.errors) && response.errors.length > 0) {
      throw new AppError("INVALID_ARGUMENT", "GitHub rejected the ready-for-review mutation.");
    }
    const data = response.data as Record<string, unknown> | undefined;
    const mutation = data?.markPullRequestReadyForReview as Record<string, unknown> | undefined;
    const result = mutation?.pullRequest as Record<string, unknown> | undefined;
    if (!result || result.id !== nodeId || result.number !== pullNumber || result.isDraft !== false) {
      throw unavailableError(true);
    }
  }

  mergePullRequest(
    owner: string,
    repository: string,
    pullNumber: number,
    request: GitHubMergePullRequestRequest,
    context?: OperationContext,
  ): Promise<GitHubMergeRecord> {
    return performGitHubRequest<GitHubMergeRecord>(
      this.#credentialProvider,
      this.#fetchImpl,
      {
        method: "PUT",
        path: `/repos/${segment(owner)}/${segment(repository)}/pulls/${positiveInteger(pullNumber)}/merge`,
        body: request,
        mutation: true,
      },
      context,
    );
  }

  /** Internal mutation guard. A missing branch is not an authorization failure:
   * verify the repository and applicable rules before treating it as absent. */
  async getBranchProtection(owner: string, repository: string, branch: string,
    context?: OperationContext): Promise<GitHubBranchProtection> {
    const repo = await this.getRepository(owner, repository, context);
    if (typeof repo.full_name !== "string" ||
        repo.full_name.toLowerCase() !== (owner + "/" + repository).toLowerCase()) {
      throw new AppError("GIT_REMOTE_CHANGED", "GitHub branch protection repository identity could not be verified.");
    }
    const detail = await performGitHubRequest<unknown>(this.#credentialProvider, this.#fetchImpl, {
      method: "GET", path: repositoryResourcePath(owner, repository, ["branches", branch]),
      mutation: false, notFoundAsUndefined: true,
    }, context);
    if (detail !== undefined) {
      if (typeof detail !== "object" || detail === null || !("name" in detail) ||
          detail.name !== branch || !("protected" in detail) || typeof detail.protected !== "boolean") {
        throw new AppError("GIT_REMOTE_CHANGED", "GitHub branch protection could not be verified.");
      }
      return { exists: true, protected: detail.protected };
    }
    const rules = await performGitHubRequest<unknown>(this.#credentialProvider, this.#fetchImpl, {
      method: "GET", path: repositoryResourcePath(owner, repository, ["rules", "branches", branch]),
      mutation: false,
      // Private repositories without a plan supporting protections cannot have
      // active branch rules. Do not infer this from a generic 403, or for forks
      // that may inherit protections from another repository.
      ...(repo.visibility === "private" && repo.private === true && repo.fork === false
        ? { recognizeRulesPlanUnavailability: true as const } : {}),
    }, context);
    if (rules === RULES_PLAN_UNAVAILABLE) {
      return { exists: false, protected: false, rulesUnavailableOnPlan: true };
    }
    if (!Array.isArray(rules)) {
      throw new AppError("GIT_REMOTE_CHANGED", "GitHub branch rules could not be verified.");
    }
    return { exists: false, protected: rules.length > 0 };
  }

  async readRepositoryResource(owner: string, repository: string,
    resource: readonly (string | number)[], query: Readonly<Record<string, string>>,
    context?: OperationContext): Promise<unknown> {
    const search = new URLSearchParams(query).toString();
    return performGitHubRequest<unknown>(this.#credentialProvider, this.#fetchImpl, {
      method: "GET",
      path: repositoryResourcePath(owner, repository, resource) + (search ? `?${search}` : ""),
      mutation: false,
    }, context);
  }

  async createRepositoryResource(owner: string, repository: string,
    resource: readonly (string | number)[], body: object,
    context?: OperationContext): Promise<unknown> {
    return performGitHubRequest<unknown>(this.#credentialProvider, this.#fetchImpl, {
      method: "POST",
      path: repositoryResourcePath(owner, repository, resource),
      body,
      mutation: true,
    }, context);
  }

  /** Streams a job log and keeps only its last tailBytes. GitHub answers with a
   * 302 to signed blob storage, which is fetched without the GitHub token. */
  async getJobLogTail(owner: string, repository: string, jobId: number, tailBytes: number,
    context?: OperationContext): Promise<{ text: string; truncated: boolean }> {
    const signal = context?.signal;
    if (signal?.aborted) throw abortSignalError(signal, "GitHub request was cancelled.");
    const credential = await this.#credentialProvider.getCredential(context);
    if (signal?.aborted) throw abortSignalError(signal, "GitHub request was cancelled.");
    const path = `/repos/${segment(owner)}/${segment(repository)}/actions/jobs/${positiveInteger(jobId)}/logs`;
    let response: Response;
    try {
      response = await this.#fetchImpl(GITHUB_API_BASE_URL + path, {
        method: "GET", redirect: "manual", cache: "no-store",
        headers: { Accept: GITHUB_ACCEPT, "X-GitHub-Api-Version": GITHUB_API_VERSION,
          Authorization: `Bearer ${credential.token}` },
        ...(signal === undefined ? {} : { signal }),
      });
    } catch {
      if (signal?.aborted) throw abortSignalError(signal, "GitHub request was cancelled.");
      throw unavailableError(false);
    }
    if (response.status === 302) {
      const location = response.headers.get("location");
      await discardBody(response);
      const url = trustedJobLogUrl(location);
      try {
        // Never forward the GitHub bearer token across origins.
        response = await this.#fetchImpl(url.href, { method: "GET", redirect: "error", cache: "no-store",
          ...(signal === undefined ? {} : { signal }) });
      } catch {
        if (signal?.aborted) throw abortSignalError(signal, "GitHub request was cancelled.");
        throw unavailableError(false);
      }
    }
    if (!response.ok) {
      await discardBody(response);
      if (response.status === 401 || response.status === 403) {
        throw new AppError("AUTHENTICATION_FAILED", "GitHub authentication failed " + safeClientErrorDiagnostic(response));
      }
      if (response.status === 404 || response.status === 410) {
        throw new AppError("INVALID_ARGUMENT", "GitHub job log is not available " + safeClientErrorDiagnostic(response));
      }
      throw unavailableError(false);
    }
    return readTail(response, tailBytes);
  }
}

const MAX_JOB_LOG_STREAM_BYTES = 64 * 1024 * 1024;

function repositoryResourcePath(owner: string, repository: string,
  resource: readonly (string | number)[]): string {
  if (resource.length === 0 || resource.length > 6) {
    throw new AppError("INVALID_ARGUMENT", "Invalid GitHub resource path.");
  }
  const parts = resource.map((part) => {
    if (typeof part === "number") return positiveInteger(part);
    if (part.length === 0 || part.length > 255 || part === "." || part === ".." ||
      /[\u0000-\u001f\u007f]/u.test(part)) {
      throw new AppError("INVALID_ARGUMENT", "Invalid GitHub resource path.");
    }
    return segment(part);
  });
  return `/repos/${segment(owner)}/${segment(repository)}/${parts.join("/")}`;
}

function trustedJobLogUrl(location: string | null): URL {
  let url: URL;
  try {
    if (!location || location.length > 8192) throw new Error("missing");
    url = new URL(location);
  } catch {
    throw new AppError("INTERNAL_ERROR", "GitHub returned an untrusted job log redirect.");
  }
  const host = url.hostname.toLowerCase();
  const trustedHost = host.endsWith(".blob.core.windows.net") ||
    host.endsWith(".actions.githubusercontent.com") ||
    host === "results-receiver.actions.githubusercontent.com";
  if (url.protocol !== "https:" || !trustedHost || url.username || url.password ||
    (url.port !== "" && url.port !== "443") || url.hash) {
    throw new AppError("INTERNAL_ERROR", "GitHub returned an untrusted job log redirect.");
  }
  return url;
}

async function readTail(response: Response, tailBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_JOB_LOG_STREAM_BYTES) {
        await reader.cancel();
        throw new AppError("LIMIT_EXCEEDED", "GitHub job log exceeded the configured limit.");
      }
      chunks.push(value);
      kept += value.byteLength;
      while (chunks.length > 1 && kept - chunks[0]!.byteLength >= tailBytes) {
        kept -= chunks.shift()!.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(kept);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const tail = merged.byteLength > tailBytes ? merged.subarray(merged.byteLength - tailBytes) : merged;
  return { text: new TextDecoder().decode(tail), truncated: total > tail.byteLength };
}

// Fixed installation-only variant. Keep provider data inside this transport.
// The general repository helpers cannot pin a credential across requests,
// require a 201, or distinguish a missing ref from other read failures.
export class ValidationBranchRejection extends Error {}

export interface ValidationInstallation {
  // The issuer must return the metadata and credential from ONE existing issuance.
  // No scope inference from HTTP success, repository metadata or client input.
  getCredential(context: OperationContext): Promise<GitHubCredential & {
    issuance: { purpose?: string; repositoryId: number; expiresAt: number;
      permissions: { contents: string; workflows: string; actions?: string } };
  }>;
}

// Request-local snapshot. Never re-resolve the provider between preview and dispatch.
export async function pinValidationInstallation(provider: ValidationInstallation, context: OperationContext): Promise<ValidationInstallation> {
  const { source, token, issuance } = await provider.getCredential(context);
  const snapshot = Object.freeze({ source, token, issuance: Object.freeze({
    repositoryId: issuance.repositoryId, expiresAt: issuance.expiresAt,
    ...(issuance.purpose === undefined ? {} : { purpose: issuance.purpose }),
    permissions: Object.freeze({ ...issuance.permissions }),
  }) });
  return Object.freeze({ getCredential: async () => snapshot });
}

export async function validationBranchRequests(
  provider: ValidationInstallation, repositoryId: number, transport: typeof fetch,
  branch: string, commitSha: string, context: OperationContext,
) {
  if (!/^validation\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(branch) || !/^[a-f0-9]{40}$/u.test(commitSha)) {
    throw new Error("INVALID_VALIDATION_TARGET");
  }
  const credential = await provider.getCredential(context);
  if (credential.source !== "github-app-installation" || !credential.token?.trim()) {
    throw new Error("INSTALLATION_REQUIRED");
  }
  const proof = credential.issuance;
  if (proof?.purpose !== undefined || proof?.repositoryId !== repositoryId || proof.permissions?.contents !== "write" ||
      proof.permissions.workflows !== "write" || !Number.isSafeInteger(proof.expiresAt)) {
    throw new Error("INSTALLATION_WRITE_PROOF_REQUIRED");
  }
  const expiry = proof.expiresAt;
  const frozen = { source: credential.source, token: credential.token } as const;
  const pinned = { getCredential: async () => frozen };
  const root = "/repos/iFael/mcp-access-stack/git/";
  const call = (request: FixedRequest) => {
    if (Date.now() >= expiry) throw new Error("INSTALLATION_EXPIRED");
    const timeout = AbortSignal.timeout(10_000);
    const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
    return performGitHubRequest<unknown>(pinned, transport, { ...request, validationBranch: true }, { signal });
  };
  function read(path: string, optional = false) {
    return call({ method: "GET", path, mutation: false, expectedStatus: 200,
      ...(optional ? { notFoundAsUndefined: true } : {}) });
  }
  return {
    installation: () => read("/installation/repositories?per_page=2"),
    lookup: () => read(root + "ref/heads/" + branch, true),
    commit: () => read(root + "commits/" + commitSha),
    main: () => read(root + "ref/heads/main"),
    create: () => call({ method: "POST", path: root + "refs", mutation: true,
      expectedStatus: 201, body: { ref: "refs/heads/" + branch, sha: commitSha } }),
  };
}

export function verifyInstallationRepository(response: unknown, repositoryId: number) {
  const scope = object(response);
  requireCommit(scope.total_count === 1 && Array.isArray(scope.repositories) && scope.repositories.length === 1);
  const repo = object(scope.repositories[0]);
  requireCommit(repo.id === repositoryId && repo.full_name === commitRepo && repo.default_branch === "main" &&
    repo.fork === false && repo.archived === false && repo.disabled === false, "COMMIT_REPOSITORY_MISMATCH");
}

// Host-only evidence. The same protected issuance is checked before each GET
// and once more before returning. No grant, token or writable client escapes.
export async function observeRecoveryPreserveAccess(
  binding: Awaited<ReturnType<typeof bindScopedInstallation>>, expectedMainSha: string,
  context: OperationContext, transport: typeof fetch = fetch,
) {
  return withinPreservationDeadline(context, async (active, deadline) =>
    (await qualifyPreservation(binding, expectedMainSha, active, transport, false, deadline)).evidence);
}

async function qualifyPreservation(
  binding: Awaited<ReturnType<typeof bindScopedInstallation>>, expectedMainSha: string,
  context: OperationContext, transport: typeof fetch, historical = false, deadlineMs = Infinity,
) {
  try {
    const limit = Math.min(Date.now() + 30_000, deadlineMs,
      context.deadline ? Date.parse(context.deadline.deadlineAt) : Infinity);
    requireCommit(gitId.test(expectedMainSha) && binding.repositoryId === commitRepoId &&
      context.ownerScope === "user:" + binding.ownerId && limit > Date.now());
    const timeout = AbortSignal.timeout(Math.max(0, limit - Date.now()));
    const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
    const active = { ...context, signal };
    const selected = await binding.installation.getCredential(active);
    const { purpose, permissions, expiresAt, repositoryId } = selected.issuance;
    requireCommit(purpose === recoveryPurpose && repositoryId === commitRepoId &&
      selected.source === "github-app-installation" && permissions.actions === "write" &&
      permissions.contents === "read" && permissions.workflows === "none");
    const end = Math.min(expiresAt, limit);
    const pinned = { async getCredential() {
      const now = await binding.installation.getCredential(active);
      requireCommit(now.source === selected.source && now.token === selected.token &&
        JSON.stringify(now.issuance) === JSON.stringify(selected.issuance) && !signal.aborted && Date.now() < end);
      return selected;
    } };
    const read = (path: string) => performGitHubRequest<unknown>(pinned, transport,
      { method:"GET", path, mutation:false, expectedStatus:200, validationBranch:true }, active);
    verifyInstallationRepository(await read("/installation/repositories?per_page=2"), repositoryId);
    const root = "/repos/" + commitRepo;
    const workflows = new Map<string, unknown>();
    for (const workflow of ["edge-cas-candidate-stage.yml", "edge-catalog-activate.yml"]) {
      const record = object(await read(root + "/actions/workflows/" + workflow));
      requireCommit(record.path === ".github/workflows/" + workflow && record.state === "active");
      workflows.set(workflow, record.id);
    }
    if (!historical) {
      const ref = object(await read(root + "/git/ref/heads/main"));
      const target = object(ref.object);
      requireCommit(ref.ref === "refs/heads/main" && target.type === "commit" && target.sha === expectedMainSha);
    }
    await pinned.getCredential();
    const evidence = { purpose, source: selected.source, repository: commitRepo, permissions, expiresAt } as const;
    return { active, evidence, pinned, end, workflows };
  } catch {
    throw new AppError("CAPABILITY_UNSUPPORTED", "Protected recovery workflow access unverified.");
  }
}

// A fixed, operation-scoped adapter over the same GitHub transport. A
// reconciliation may only observe its own intent, even after MAIN advances.
export async function preparePreservation(route: PreservationContext, target: GitHubReleaseWorkflowInput,
  mode: "dispatch" | "reconcile", context: OperationContext, receipts: MutationReceiptStore): Promise<GitHubWorkflowApiClient> {
  try {
    const input = Object.freeze({ ...target });
    assertPreservation(input, route);
    const { workflow, operationId, expectedMainSha, stageRunId, owner, repository } = input;
    const stage = workflow === stageWorkflow;
    const observe = mode === "reconcile";
    const transport = route.authority.transport ?? fetch;
    requireCommit(!!context.ownerScope && (observe || mode === "dispatch"));
    const identity = preservationIdentity(input, context.ownerScope, route);
    const { active, pinned, end, workflows } = await qualifyPreservation(
      route.authority.binding, expectedMainSha, context, transport, observe, route.deadlineMs);
    const decision = preservationDecision(route, operationId, identity.canonicalArgumentsDigest, active, observe);
    const approval = await decision();
    const workflowId = workflows.get(workflow);
    requireCommit(typeof workflowId === "number" && Number.isSafeInteger(workflowId) && workflowId > 0);
    const client = new GitHubHttpClient({ credentialProvider: pinned,
      fetchImpl: (url, init) => transport(url, { ...init, redirect: "error", cache: "no-store" }) });

    const stageId = route.stageOperationId;
    const stageReceipt = stageId === undefined ? undefined : preservationIdentity({
      workspaceId: input.workspaceId, owner, repository, workflow: stageWorkflow, operationId: stageId,
      expectedMainSha, vm2RolloutLane: recoveryPurpose, expectedContractRevision: route.snapshot.expectedContractRevision,
      expectedActiveDeploymentId: input.expectedActiveDeploymentId, expectedActiveVersionId: input.expectedActiveVersionId,
    }, context.ownerScope, { snapshot: route.snapshot });
    const checkStage = async () => {
      if (stage || observe) return;
      requireCommit(stageId && stageReceipt && stageRunId);
      await requireReceipt(receipts, stageReceipt, "completed", stageId);
      const prior = requireRunSource(await client.getWorkflowRun(owner, repository, stageRunId, active),
        stageWorkflow, workflows.get(stageWorkflow), expectedMainSha, approval.actorId, "mcp-edge-stage-" + stageId);
      requireCommit(prior.id === stageRunId && prior.status === "completed" && prior.conclusion === "success");
    };
    await checkStage();
    let started = false;
    return {
      getMainRef: () => client.getMainRef(owner, repository, active),
      async getWorkflowRuns() {
        const runs = await client.getWorkflowRuns(owner, repository, workflow, expectedMainSha, active);
        const title = (stage ? "mcp-edge-stage-" : "mcp-edge-catalog-") + operationId;
        for (const run of runs.workflow_runs) {
          if (run.display_title === title) requireRunSource(run, workflow, workflowId, expectedMainSha, approval.actorId, title);
        }
        approval.assertCurrent();
        return runs;
      },
      async dispatchWorkflow(sentOwner, sentRepo, sentWorkflow, sentSha, wire) {
        requireCommit(!observe && !started);
        started = true;
        const expected = workflowInputs(input);
        requireCommit(sentOwner === owner && sentRepo === repository && sentWorkflow === workflow &&
          sentSha === expectedMainSha && wire.vm2_rollout_lane === recoveryPurpose &&
          Object.keys(wire).length === Object.keys(expected).length &&
          Object.entries(expected).every(([k, v]) => Object.hasOwn(wire, k) && wire[k] === v));
        const inputs = { ...expected, expected_main_sha: expectedMainSha };
        const finalDecision = await decision();
        requireCommit(route.verifyHealth);
        await route.verifyHealth();
        await checkStage();
        await requireReceipt(receipts, identity, "executing", operationId);
        const ref = await client.getMainRef(owner, repository, active);
        requireCommit(ref.ref === "refs/heads/main" && ref.object.type === "commit" && ref.object.sha === expectedMainSha);
        // The transport is the last synchronous boundary after credential
        // selection. A receipt cannot replace an unexpired live decision.
        await performGitHubRequest(pinned, (url, init) => {
          finalDecision.assertCurrent();
          requireCommit(Date.now() < end);
          return transport(url, init);
        }, { method: "POST",
          path: "/repos/" + commitRepo + "/actions/workflows/" + workflow + "/dispatches",
          body: { ref: "main", inputs }, validationBranch: true, mutation: true, expectedStatus: 204 }, active);
      },
    };
  } catch {
    throw new AppError("CAPABILITY_UNSUPPORTED", "Protected workflow admission unavailable.");
  }
}

// Fixed Git Data adapter. No generic path, raw ref operation or credential
// selector is exposed to the tool. The owner host supplies a single issuance.
export async function commitBranchRequests(provider: ValidationInstallation, repositoryId: number,
  transport: typeof fetch, plan: CommitPlan, context: OperationContext,
  grant: { expiresAtMs: number; beforeWrite(expectedSha: string | null, checkIssuance: () => Promise<void>): Promise<void> }) {
  const { branch, baseSha, treeSha, workflows } = plan;
  requireCommit(/^(?:fix|feat|docs|chore|refactor|test)\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(branch) &&
    gitId.test(baseSha) && gitId.test(treeSha) && repositoryId === commitRepoId &&
    workflows === plan.files.some(file => file.path.toLowerCase().startsWith(".github/workflows/")));
  const pinned = await pinValidationInstallation(provider, context);
  const credential = await pinned.getCredential(context);
  const proof = credential.issuance;
  requireCommit(credential.source === "github-app-installation" && credential.token?.trim() &&
    proof.purpose === commitPurpose && proof.repositoryId === repositoryId &&
    proof.permissions.contents === "write" && proof.permissions.actions === "none" &&
    proof.permissions.workflows === (workflows ? "write" : "none") && Number.isSafeInteger(proof.expiresAt),
    "INSTALLATION_WRITE_PROOF_REQUIRED");
  const root = "/repos/" + commitRepo;
  const call = (request: FixedRequest) => {
    const deadline = request.mutation ? Math.min(proof.expiresAt, grant.expiresAtMs) : proof.expiresAt;
    const remaining = Math.min(deadline, context.deadline ? Date.parse(context.deadline.deadlineAt) : Infinity) - Date.now();
    requireCommit(remaining > 0 && !context.signal?.aborted, "INSTALLATION_EXPIRED");
    const timeout = AbortSignal.timeout(Math.min(remaining, 10_000));
    const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
    return performGitHubRequest<unknown>(pinned, transport, { ...request, validationBranch: true }, { signal });
  };
  function get(path: string, optional = false) {
    return call({ method: "GET", path, mutation: false, expectedStatus: 200,
      ...(optional ? { notFoundAsUndefined: true } : {}) });
  }
  async function checkIssuance() {
    const now = await provider.getCredential(context);
    requireCommit(now.source === credential.source && now.token === credential.token &&
      now.issuance.purpose === proof.purpose && now.issuance.permissions.actions === proof.permissions.actions &&
      now.issuance.repositoryId === proof.repositoryId && now.issuance.expiresAt === proof.expiresAt &&
      now.issuance.permissions.contents === proof.permissions.contents &&
      now.issuance.permissions.workflows === proof.permissions.workflows, "COMMIT_IDENTITY_CHANGED");
  }
  async function post(resource: "trees" | "commits" | "refs", body: object, bound: string | null = null) {
    // Bracket the asynchronous approval read with checks of the pinned issuance.
    await checkIssuance();
    await grant.beforeWrite(bound, checkIssuance);
    return call({ method: "POST", path: root + "/git/" + resource, body, mutation: true, expectedStatus: 201 });
  }
  return {
    scope: () => get("/installation/repositories?per_page=2"),
    lookup: () => get(root + "/git/ref/heads/" + branch, true),
    main: () => get(root + "/git/ref/heads/main"),
    rules: () => get(root + "/rules/branches/" + encodeURIComponent(branch) + "?per_page=100"),
    // Read query only. Active rulesets alone cannot exclude wildcard classic protections.
    classic: () => call({ method: "POST", path: "/graphql", mutation: false, expectedStatus: 200,
      body: { query: 'query { repository(owner:"iFael", name:"mcp-access-stack") { databaseId nameWithOwner ' +
        'branchProtectionRules(first:100) { totalCount nodes { pattern } pageInfo { hasNextPage } } } }' } }),
    commit(sha: string) {
      requireCommit(gitId.test(sha));
      return get(root + "/git/commits/" + sha);
    },
    tree(sha: string) {
      requireCommit(gitId.test(sha));
      return get(root + "/git/trees/" + sha + "?recursive=1");
    },
    createTree(base: string, changes: TreeChange[]) {
      requireCommit(gitId.test(base));
      return post("trees", { base_tree: base, tree: changes });
    },
    createCommit: () => post("commits", { message: branch, tree: treeSha, parents: [baseSha] }),
    createRef(sha: string) {
      requireCommit(gitId.test(sha) && sha !== baseSha);
      return post("refs", { ref: "refs/heads/" + branch, sha }, sha);
    },
  };
}

interface FixedRequest {
  observeUserScopes?: (raw: string | null) => void;
  validationBranch?: true;
  method: "GET" | "POST" | "PUT" | "PATCH";
  path: string;
  body?: object;
  mutation: boolean;
  expectedStatus?: number;
  notFoundAsUndefined?: true;
  recognizeRulesPlanUnavailability?: true;
}

async function performGitHubRequest<T>(
  credentialProvider: GitHubCredentialProvider,
  fetchImpl: typeof fetch,
  request: FixedRequest,
  context?: OperationContext,
): Promise<T> {
  const signal = context?.signal;
  if (signal?.aborted) {
    throw abortSignalError(signal, "GitHub request was cancelled.");
  }
  const credential = await credentialProvider.getCredential(context);
  if (signal?.aborted) {
    throw abortSignalError(signal, "GitHub request was cancelled.");
  }

  const headers: Record<string, string> = {
    Accept: GITHUB_ACCEPT,
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    Authorization: `Bearer ${credential.token}`,
  };
  const init: RequestInit = {
    method: request.method,
    headers,
    ...(request.validationBranch || request.observeUserScopes ? { redirect: "error" as const, cache: "no-store" as const } : {}),
    ...(request.recognizeRulesPlanUnavailability ? { redirect: "error" as const } : {}),
    ...(signal === undefined ? {} : { signal }),
  };
  if (request.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(request.body);
  }

  let response: Response;
  try {
    response = await fetchImpl(`${GITHUB_API_BASE_URL}${request.path}`, init);
  } catch {
    if (signal?.aborted && !request.mutation) {
      throw abortSignalError(signal, "GitHub request was cancelled.");
    }
    throw unavailableError(request.mutation);
  }

  if (!response.ok) {
    // Only the fixed private-repository rules lookup may classify this exact
    // documented entitlement failure. Never reflect GitHub error bodies.
    if (response.status === 403 && request.recognizeRulesPlanUnavailability &&
        await isRulesPlanUnavailable(response)) {
      return RULES_PLAN_UNAVAILABLE as T;
    }
    await discardBody(response);
    if (request.validationBranch && request.mutation && response.status >= 400 &&
        response.status < 500 && response.status !== 408) {
      throw new ValidationBranchRejection("GITHUB_CREATE_" + response.status);
    }
    if (response.status === 404 && request.method === "GET" && request.notFoundAsUndefined) return undefined as T;
    if (response.status === 401 || response.status === 403) {
      throw new AppError("AUTHENTICATION_FAILED",
        "GitHub authentication failed " + safeClientErrorDiagnostic(response));
    }
    if (response.status >= 400 && response.status < 500) {
      throw new AppError("INVALID_ARGUMENT",
        "GitHub rejected the typed request " + safeClientErrorDiagnostic(response));
    }
    throw unavailableError(request.mutation);
  }

  if (request.expectedStatus !== undefined && response.status !== request.expectedStatus) {
    await discardBody(response);
    throw unavailableError(request.mutation);
  }
  if (request.observeUserScopes && response.redirected) {
    await discardBody(response);
    throw unavailableError(false);
  }
  const text = await readResponseTextBounded(response);
  request.observeUserScopes?.(response.headers.get("x-oauth-scopes"));
  if (text.length === 0) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new AppError("INTERNAL_ERROR", "GitHub returned an invalid response.");
  }
}

function safeClientErrorDiagnostic(response: Response): string {
  const status = response.status;
  // Classification is derived solely from HTTP status, never untrusted text.
  const category = status === 400 ? "bad_request"
    : status === 401 ? "unauthorized"
    : status === 403 ? "forbidden"
    : status === 404 ? "not_found"
    : status === 405 ? "method_not_allowed"
    : status === 409 ? "conflict"
    : status === 422 ? "validation_failed"
    : status === 429 ? "rate_limited"
    : "other_client_error";
  const rawRequestId = response.headers.get("x-github-request-id");
  // GitHub correlation IDs are hexadecimal colon-separated groups. Reject
  // unexpected formats instead of sanitizing and echoing hostile headers.
  const requestId = rawRequestId !== null && rawRequestId.length <= 64 &&
    /^[A-F0-9]{2,12}(?::[A-F0-9]{2,12}){1,5}$/u.test(rawRequestId)
    ? rawRequestId : undefined;
  return `(HTTP ${status}; category=${category}${requestId ? `; requestId=${requestId}` : ""}).`;
}

function unavailableError(mutation: boolean): AppError {
  return new AppError("AGENT_UNAVAILABLE", "GitHub API is unavailable.", {
    details: mutation
      ? { outcome: "unknown" }
      : { retryable: true, outcome: "not_started" },
  });
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {}
}

async function isRulesPlanUnavailable(response: Response): Promise<boolean> {
  if (response.redirected ||
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return false;
  }
  try {
    const body: unknown = JSON.parse(await readResponseTextBounded(response, 4096));
    return typeof body === "object" && body !== null && !Array.isArray(body) &&
      "message" in body && body.message === RULES_PLAN_UNAVAILABLE_MESSAGE;
  } catch {
    return false;
  }
}

async function readResponseTextBounded(response: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new AppError("LIMIT_EXCEEDED", "GitHub response exceeded the configured limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function segment(value: string): string {
  return encodeURIComponent(value);
}

function positiveInteger(value: number): string {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new AppError("INVALID_ARGUMENT", "GitHub pull-request number must be positive.");
  }
  return String(value);
}
