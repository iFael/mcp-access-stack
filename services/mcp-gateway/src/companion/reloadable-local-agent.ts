import type {OraclePublicDistributionRequest} from "@mcp-access-stack/update-control-contract";
import {
  AppError,
  TypedConfirmationRegistry,
  type PolicyFile,
  type SourceControlExecutor,
  type WorkspaceExecutor,
} from "@vs-code-gpt/shared";
import {
  CommandConfirmationRegistry,
  InProcessWorkspaceExecutor,
  LocalAgent,
  type LocalAgentOptions,
  createOracleReleaseGitHubReadPort,
  createOracleReleaseGitHubWorkflowPort,
  type OracleReleaseGitHubWorkflowPolicy,
  type OracleReleaseGitHubReadConfig,
} from "@vs-code-gpt/local-agent";

export class ReloadableLocalAgent {
  private current: InProcessWorkspaceExecutor | null = null;
  private currentAgent:LocalAgent|null=null;
  private generation = 0;
  private validationEpoch = new AbortController();
  private readonly options: LocalAgentOptions;
  readonly workspaceExecutor: WorkspaceExecutor;
  readonly sourceControlExecutor: SourceControlExecutor;

  constructor(options: LocalAgentOptions = {}) {
    this.options = {
      ...options,
      commandConfirmationRegistry:
        options.commandConfirmationRegistry ?? new CommandConfirmationRegistry(),
      typedConfirmationRegistry:
        options.typedConfirmationRegistry ?? new TypedConfirmationRegistry(),
    };
    const proxy = new Proxy({} as InProcessWorkspaceExecutor, {
      get: (_target, property) => {
        if (property === "listWorkspaces" && this.current === null) {
          return async () => [];
        }
        if (property === "gitReceiptOriginProbe") {
          return async (...args: Parameters<NonNullable<WorkspaceExecutor["gitReceiptOriginProbe"]>>) => {
            const active = this.current, generation = this.generation;
            if (!active) return { state: "unavailable" as const };
            const result = await active.gitReceiptOriginProbe(...args);
            return this.current === active && this.generation === generation
              ? result : { state: "unavailable" as const };
          };
        }
        if (property === "receiptSnapshotPage") {
          return async (...args: Parameters<NonNullable<WorkspaceExecutor["receiptSnapshotPage"]>>) => {
            const active = this.current, generation = this.generation;
            if (!active) return { state: "unavailable" as const };
            const result = await active.receiptSnapshotPage(...args);
            return this.current === active && this.generation === generation
              ? result : { state: "unavailable" as const };
          };
        }
        if (property === "gitReceiptFenceProbe") {
          return async (...args: Parameters<NonNullable<WorkspaceExecutor["gitReceiptFenceProbe"]>>) => {
            const active = this.current, generation = this.generation;
            if (!active) return { state: "unavailable" as const };
            const result = await active.gitReceiptFenceProbe(...args);
            return this.current === active && this.generation === generation
              ? result : { state: "unavailable" as const };
          };
        }
        if (property === "resolveWorkspaceConcurrencyKey" && this.current === null) {
          return (workspaceId: string) => `unavailable:${workspaceId}`;
        }
        const active = this.current;
        if (!active) {
          return (..._args: unknown[]) => {
            throw new AppError("WORKSPACE_NOT_FOUND", "No local MCP V3 repository is materialized on this device.");
          };
        }
        const value = Reflect.get(active, property);
        return typeof value === "function" ? value.bind(active) : value;
      },
    });
    this.workspaceExecutor = proxy;
    this.sourceControlExecutor = proxy;
  }

  /** Read port follows policy reload and discards observations that finish
   * after policy revocation. Never capture a stale LocalAgent. */
  oracleSourceReadPort(config:OracleReleaseGitHubReadConfig){
    const checked=async<T>(operation:(agent:LocalAgent)=>Promise<T>):Promise<T>=>{
      const active=this.currentAgent,epoch=this.generation;
      if(!active)throw new AppError("WORKSPACE_NOT_FOUND","Oracle source host offline.");
      const result=await operation(active);
      if(epoch!==this.generation || this.currentAgent!==active){
        throw new AppError("PERMISSION_DENIED","Oracle source policy changed during read.");
      }
      return result;
    };
    return createOracleReleaseGitHubReadPort({
      releaseReadGitHubMainHead:(input,context)=>checked(agent=>
        agent.releaseReadGitHubMainHead(input,context)),
      githubGetCommitChecks:(input,context)=>checked(agent=>
        agent.githubGetCommitChecks(input,context)),
      releaseReadCanonicalMainCi:(input,sha,context)=>checked(agent=>
        agent.releaseReadCanonicalMainCi(input,sha,context)),
    },config);
  }

  /** Every workflow RPC uses the current LocalAgent, not the previous policy
   * generation. If reload races an in-flight dispatch, the result is
   * outcome_unknown; never issue the request again under a new generation. */
  oracleWorkflowPort(config:OracleReleaseGitHubReadConfig,
    policy:OracleReleaseGitHubWorkflowPolicy) {
    const checked=async<T>(operation:(agent:LocalAgent)=>Promise<T>):Promise<T>=>{
      const active=this.currentAgent,epoch=this.generation;
      if(!active)throw new AppError("WORKSPACE_NOT_FOUND","Oracle workflow host offline.");
      const result=await operation(active);
      if(epoch!==this.generation || active!==this.currentAgent){
        throw new AppError("PERMISSION_DENIED","Oracle workflow policy changed during operation.");
      }
      return result;
    };
    const pinned=createOracleReleaseGitHubWorkflowPort({
      githubWorkflowOperation:(input,context)=>checked(agent=>
        agent.githubWorkflowOperation(input,context)),
      releaseVerifyGitHubLightweightTag:(input,tag,sha,context)=>checked(agent=>
        agent.releaseVerifyGitHubLightweightTag(input,tag,sha,context)),
      releaseInspectGitHubPublicDistribution:(input,runId,tag,sha,context)=>checked(agent=>
        agent.releaseInspectGitHubPublicDistribution(input,runId,tag,sha,context)),
    },config,{
      authorizeWorkflow:input=>checked(async()=>policy.authorizeWorkflow(input)),
      authorizeTagRead:(tag,sha)=>checked(async()=>policy.authorizeTagRead(tag,sha)),
      authorizeDistributionRead:input=>checked(async()=>
        await policy.authorizeDistributionRead?.(input)===true),
    });
    // A workflow frame can never select the GitHub account, repository, scope
    // or workspace: these exist only in the trusted host enrollment.
    return {
      workflowOperation:(input:Omit<Parameters<typeof pinned.workflowOperation>[0],
        "workspaceId"|"owner"|"repository">)=>pinned.workflowOperation({
          ...input,workspaceId:config.workspaceId,owner:config.owner,
          repository:config.repository,
        }),
      verifyLightweightTag:(tag:string,sha:string)=>pinned.verifyLightweightTag(tag,sha),
      inspectPublicDistribution:(input:OraclePublicDistributionRequest)=>
        pinned.inspectPublicDistribution(input),
    };
  }

  commitBranchPort(): LocalAgent["githubCreateCommitBranch"] | undefined {
    if (!this.options.commitBranch) return undefined;
    return async (input, context = {}) => {
      const epoch = this.validationEpoch.signal;
      const signal = context.signal ? AbortSignal.any([epoch, context.signal]) : epoch;
      const result = await this.localAgent().githubCreateCommitBranch(input, { ...context, signal });
      if (signal.aborted) throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED", "Commit branch policy changed.");
      return result;
    };
  }

  /** The gateway supplies the authenticated owner. No fallback across reloads. */
  validationRefPort(): LocalAgent["githubCreateValidationBranch"] | undefined {
    if (!this.options.validationBranch) return undefined;
    return async (input, context = {}) => {
      const epoch = this.validationEpoch.signal;
      const signal = context.signal ? AbortSignal.any([epoch, context.signal]) : epoch;
      const result = await this.localAgent().githubCreateValidationBranch(input, { ...context, signal });
      if (signal.aborted) throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED", "Validation policy changed.");
      return result;
    };
  }

  get ready(): boolean {
    return this.current !== null;
  }

  /** Repository bindings require an active validated workspace policy, not audit availability. */
  protectRepositoryOperations<T extends object>(port: T): T {
    return new Proxy(port, {
      get: (target, property) => {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (!this.ready) {
            throw new AppError("WORKSPACE_NOT_FOUND", "Repository operations require a validated workspace policy.");
          }
          return Reflect.apply(value, target, args);
        };
      },
    });
  }

  /** The LocalAgent the current policy built, for work that outlives one generation. */
  localAgent(): LocalAgent {
    if (!this.currentAgent) throw new AppError("WORKSPACE_NOT_FOUND", "No local MCP V3 repository is materialized on this device.");
    return this.currentAgent;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  async reload(policy: PolicyFile | null): Promise<void> {
    // Never continue serving an earlier policy if validation or auditing fails.
    // Increment first so generation-bound calls cannot reuse a revoked agent.
    this.currentAgent = null;
    this.current = null;
    this.validationEpoch.abort();
    this.validationEpoch = new AbortController();
    const generation = ++this.generation;
    if (!policy) return;

    const agent = await LocalAgent.createFromPolicy(policy, this.options);
    if (generation !== this.generation) return;
    this.currentAgent = agent;
    this.current = new InProcessWorkspaceExecutor(agent);
  }
}
