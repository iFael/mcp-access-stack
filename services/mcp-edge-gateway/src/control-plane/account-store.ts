import type { AuthenticatedEdgePrincipal } from "@mcp-access-stack/edge-protocol";
import { receiptOriginRepositoryMatches } from "./cloud-audit-store.js";
import { receiptDispatchReplyId, receiptDispatchRpcDigest } from "./receipt-fence-proof.js";
import { MAX_EDGE_RESPONSE_BODY_BYTES } from "../protocol.js";
import { readBrowserRuntimeAffinity } from "./browser-routing.js";

export interface AccountStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
}

export type AccountUser = {
  version: 2;
  id: string;
  displayName: string;
  normalizedName: string;
  createdAt: string;
};

type LegacyAccountUser = {
  version: 1;
  id: string;
  displayName: string;
  normalizedName: string;
  passwordSalt: string;
  passwordVerifier: string;
  createdAt: string;
};

export type SingleUserIdentityMigrationInput = {
  fromUserId: string;
  toUser: {
    id: string;
    displayName: string;
    createdAt: string;
  };
};

export type SingleUserIdentityMigrationResult = {
  user: AccountUser;
  repositoryCount: number;
  deviceCount: number;
  materializationCount: number;
  alreadyMigrated: boolean;
};

export type RepositoryRole = "owner" | "editor" | "viewer";

export type StoredRepository = {
  version: 1;
  id: string;
  ownerUserId: string;
  name: string;
  normalizedName: string;
  visibility: "private" | "shared";
  remoteUrls?: string[];
  members: Array<{ userId: string; role: RepositoryRole }>;
  createdAt: string;
  updatedAt: string;
};

type BrowserOnlyRegistrationPrincipal = Readonly<Pick<AuthenticatedEdgePrincipal, "userId" | "ownerScope">>;

type BrowserOnlyRegistration = Readonly<{
  version: 1;
  id: string;
  ownerUserId: string;
  routeClass: "browser-only";
  expiresAt: string;
  revokedAt?: string;
}>;

type ActiveBrowserOnlyPin = Readonly<{
  version: 1;
  registrationId: string;
  ownerUserId: string;
  purpose: "browser-only";
  keyFingerprint: string;
  keyVersion: number;
  audience: string;
  expiresAt: string;
}>;

const ACTIVE_BROWSER_ONLY_PIN_FIELDS = new Set<string>([
  "version", "registrationId", "ownerUserId", "purpose", "keyFingerprint", "keyVersion", "audience", "expiresAt",
]);

type BrowserOnlyChallengeBinding = Readonly<{
  attemptId: string;
  ownerUserId: string;
  registrationId: string;
  keyFingerprint: string;
  keyVersion: number;
  audience: string;
  purpose: "browser-only";
  runtimeId: string;
  browserEpoch: string;
  connectionGeneration: number;
}>;

// Internal output of a managed verifier, never parsed from a request here.
type VerifiedBrowserOnlyChallenge = BrowserOnlyChallengeBinding & { readonly state: "verified" };
type PendingBrowserOnlyChallenge = BrowserOnlyChallengeBinding & Readonly<{
  version: 1;
  issuedAt: string;
  expiresAt: string;
}>;

const BROWSER_CHALLENGE_BINDING_FIELDS = [
  "attemptId", "ownerUserId", "registrationId", "keyFingerprint", "keyVersion",
  "audience", "purpose", "runtimeId", "browserEpoch", "connectionGeneration",
] as const;
const BROWSER_CHALLENGE_FIELDS = new Set<string>([...BROWSER_CHALLENGE_BINDING_FIELDS, "version", "issuedAt", "expiresAt"]);

export type StoredDevice = {
  version: 1;
  id: string;
  userId: string;
  displayName: string;
  platform: "windows" | "linux" | "macos" | "unknown";
  createdAt: string;
  lastSeenAt?: string;
  revokedAt?: string;
};

export type StoredMaterialization = {
  version: 1;
  id: string;
  repositoryId: string;
  userId: string;
  deviceId?: string;
  runtimeId?: string;
  workspaceId: string;
  path: string;
  platform: StoredDevice["platform"];
  updatedAt: string;
};

export type MaterializationUpsertInput = Omit<
  StoredMaterialization,
  "version" | "id" | "userId" | "deviceId" | "runtimeId" | "updatedAt"
> & { id?: string };

/** A durable inventory admission hold, not a proof of host quiescence. */
type ReceiptAdmissionHold = {
  version: 1; ownerUserId: string; repositoryId: string; operationId: string;
  inventoryRevision: string; phase: "held" | "activation_started";
  bindings: { hostId: string; workspaceId: string; path: string; platform: StoredDevice["platform"] }[];
};
const RECEIPT_ADMISSION_SHA = /^[a-f0-9]{64}$/u;
const RECEIPT_ADMISSION_OPERATION = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const receiptAdmissionKey = (userId: string) => "account:receipt-admission:v1:" + userId;
const cancelledReceiptAdmissionKey = (userId: string, operationId: string) => "account:receipt-admission-cancelled:v1:" + userId + ":" + operationId;
// A relay ticket survives Durable Object reconstruction and is never expired on
// timeout/disconnect. Scope is resolved from the registered actual host, not
// from a caller-supplied repository label.
type ReceiptDispatchScope = { userId: string; repositoryId: string; hostId: string; workspaceId: string; path: string; platform: StoredDevice["platform"] };
export type ReceiptDispatchBinding = { connectionId: string; rpcIdSha: string };
type ReceiptDispatch = { requestId: string; scope: ReceiptDispatchScope | null; binding?: ReceiptDispatchBinding };
function validReceiptDispatchBinding(value: unknown): value is ReceiptDispatchBinding {
  return isRecord(value) && Object.keys(value).sort().join(",")==="connectionId,rpcIdSha" &&
    typeof value.connectionId==="string" && RECEIPT_ADMISSION_OPERATION.test(value.connectionId) &&
    typeof value.rpcIdSha==="string" && RECEIPT_ADMISSION_SHA.test(value.rpcIdSha);
}
const RECEIPT_DISPATCH_KEY = "account:receipt-dispatches:v1";
// Only a future separately authorized enrollment may set this durable marker,
// after proving untracked writers drained. No public route sets or clears it.
const RECEIPT_ADMISSION_ENROLLED_KEY = "account:receipt-admission-enrolled:v1";
const MAX_RECEIPT_DISPATCHES = 256;
const MAX_RECEIPT_DISPATCH_BYTES = 96 * 1024;
const USER_IDS_KEY = "account:user-ids:v1";
const MAX_REPOSITORIES_PER_USER = 4096;
const MAX_DEVICES_PER_USER = 256;
const MAX_MATERIALIZATIONS_PER_REPOSITORY = 256;

export class EdgeAccountStore {
  constructor(private readonly storage: AccountStorage, private readonly inTransaction = false) {}

  private get transaction() {
    return this.inTransaction ? null : storageTransaction(this.storage);
  }

  private async readAdmissionHold(userId: string): Promise<ReceiptAdmissionHold | undefined> {
    const value = await this.storage.get<unknown>(receiptAdmissionKey(userId));
    if (value === undefined) return undefined;
    if (!isRecord(value) || value.version !== 1 || value.ownerUserId !== userId ||
        typeof value.repositoryId !== "string" || typeof value.operationId !== "string" ||
        !RECEIPT_ADMISSION_OPERATION.test(value.operationId) || typeof value.inventoryRevision !== "string" ||
        !RECEIPT_ADMISSION_SHA.test(value.inventoryRevision) ||
        (value.phase !== "held" && value.phase !== "activation_started") ||
        !Array.isArray(value.bindings) || value.bindings.length === 0 || value.bindings.length > MAX_MATERIALIZATIONS_PER_REPOSITORY ||
        value.bindings.some(binding => !isRecord(binding) || typeof binding.hostId !== "string" ||
          typeof binding.workspaceId !== "string" || typeof binding.path !== "string" ||
          !["windows", "linux", "macos"].includes(String(binding.platform)))) {
      throw new Error("Receipt admission state is invalid.");
    }
    return value as ReceiptAdmissionHold;
  }

  private async assertAdmissionOpen(ownerUserId: string, repositoryId: string,
    candidate?: { hostId: string; workspaceId: string; path: string; platform: StoredDevice["platform"] },
  ): Promise<void> {
    const hold = await this.readAdmissionHold(ownerUserId);
    if (hold && (hold.repositoryId === repositoryId || (candidate &&
        hold.bindings.some(binding => binding.hostId === candidate.hostId &&
          (binding.workspaceId === candidate.workspaceId ||
           materializationPathKey(binding.path, binding.platform) === materializationPathKey(candidate.path, binding.platform)))))) {
      throw new Error("Receipt admission is held.");
    }
  }

  private async receiptDispatches(): Promise<ReceiptDispatch[]> {
    const value = await this.storage.get<unknown>(RECEIPT_DISPATCH_KEY);
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > MAX_RECEIPT_DISPATCHES ||
        value.some(ticket => !isRecord(ticket) || typeof ticket.requestId !== "string" ||
          !RECEIPT_ADMISSION_OPERATION.test(ticket.requestId) ||
          (ticket.binding !== undefined && !validReceiptDispatchBinding(ticket.binding)) ||
          (ticket.scope !== null && (!isRecord(ticket.scope) ||
            ["userId","repositoryId","hostId","workspaceId","path"].some(key => !isRecord(ticket.scope) || typeof ticket.scope[key] !== "string" || !ticket.scope[key]) ||
            !["windows","linux","macos"].includes(String(ticket.scope.platform))))) ||
        new Set(value.map(ticket => ticket.requestId)).size !== value.length ||
        new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_RECEIPT_DISPATCH_BYTES) throw new Error("Receipt dispatch state is invalid.");
    return value as ReceiptDispatch[];
  }

  private async resolveReceiptDispatchScope(userId: string | undefined, hostId: string | undefined,
    workspaceId: string | undefined): Promise<ReceiptDispatchScope | null> {
    if (!userId || !hostId || !workspaceId) return null;
    const ids = await this.storage.get<unknown>(userRepositoryIdsKey(userId));
    if (!Array.isArray(ids) || ids.length > MAX_REPOSITORIES_PER_USER || new Set(ids).size !== ids.length) return null;
    const matches: ReceiptDispatchScope[] = [];
    for (const id of ids) {
      if (typeof id !== "string") return null;
      const repository = await this.storage.get<unknown>(repositoryKey(id));
      if (!isRepository(repository) || repository.id !== id || !roleFor(repository, userId)) return null;
      const materialIds = await this.storage.get<unknown>(repositoryMaterializationIdsKey(id));
      if (materialIds === undefined) continue;
      if (!Array.isArray(materialIds) || materialIds.length > MAX_MATERIALIZATIONS_PER_REPOSITORY ||
          new Set(materialIds).size !== materialIds.length) return null;
      for (const materialId of materialIds) {
        if (typeof materialId !== "string") return null;
        const item = await this.storage.get<unknown>(materializationKey(materialId));
        if (!isMaterialization(item) || item.id !== materialId || item.repositoryId !== id) return null;
        if ((item.deviceId ?? item.runtimeId) !== hostId || item.workspaceId !== workspaceId) continue;
        if (item.userId !== userId || repository.ownerUserId !== userId || !item.path || item.path.length > 4096 ||
            /[\u0000\r\n]/u.test(item.path) || !["windows","linux","macos"].includes(item.platform)) return null;
        matches.push({ userId, repositoryId: id, hostId, workspaceId, path: item.path, platform: item.platform });
      }
    }
    return matches.length === 1 ? matches[0]! : null;
  }

  async receiptAdmissionTrackingMode(userId?: string): Promise<"untracked" | "tracked" | "blocked"> {
    const enrolled = await this.storage.get<unknown>(RECEIPT_ADMISSION_ENROLLED_KEY);
    if (enrolled === true) return "tracked";
    if (enrolled !== undefined || (await this.receiptDispatches()).length !== 0) return "blocked";
    const owners = await this.storage.get<unknown>(USER_IDS_KEY);
    if (owners !== undefined && (!Array.isArray(owners) || owners.some(id => typeof id !== "string") ||
        new Set(owners).size !== owners.length)) return "blocked";
    const knownOwners = new Set((owners ?? []) as string[]);
    if (userId) knownOwners.add(userId);
    for (const owner of knownOwners) if (await this.readAdmissionHold(owner)) return "blocked";
    return "untracked";
  }

  /** The final relay must obtain a durable ticket before sending a receipt-
   * writing request. Unknown/aggregate scope cannot bypass an existing hold.
   * This drains tracked relays, not arbitrary commands or external effects. */
  async beginReceiptDispatch(requestId: string, binding: ReceiptDispatchBinding, userId?: string, hostId?: string, workspaceId?: string): Promise<boolean> {
    const transaction = this.transaction;
    if (!transaction || !RECEIPT_ADMISSION_OPERATION.test(requestId) || !validReceiptDispatchBinding(binding)) return false;
    const exactBinding={...binding};
    return transaction(async storage => {
      const accounts = new EdgeAccountStore(storage, true);
      if (await storage.get<unknown>(RECEIPT_ADMISSION_ENROLLED_KEY) !== true) return false;
      const tickets = await accounts.receiptDispatches();
      if (tickets.length >= MAX_RECEIPT_DISPATCHES || tickets.some(ticket => ticket.requestId === requestId)) return false;
      const scope = await accounts.resolveReceiptDispatchScope(userId, hostId, workspaceId);
      const owners = await storage.get<unknown>(USER_IDS_KEY);
      if (owners !== undefined && (!Array.isArray(owners) || owners.some(id => typeof id !== "string") ||
          new Set(owners).size !== owners.length)) return false;
      const knownOwners = new Set((owners ?? []) as string[]);
      if (userId) knownOwners.add(userId);
      for (const owner of knownOwners) {
        const hold = await accounts.readAdmissionHold(owner);
        if (hold && receiptDispatchOverlaps(scope, hold.repositoryId, hold.bindings)) return false;
      }
      const next = [...tickets, { requestId, scope, binding: exactBinding }];
      if (new TextEncoder().encode(JSON.stringify(next)).byteLength > MAX_RECEIPT_DISPATCH_BYTES) return false;
      await storage.put(RECEIPT_DISPATCH_KEY, next);
      return true;
    });
  }

  /** Only the relay before any send attempt can use this path. */
  async finishUnsentReceiptDispatch(requestId: string, binding: ReceiptDispatchBinding): Promise<boolean> {
    return this.finishBoundReceiptDispatch(requestId,binding);
  }

  /** Terminal relay response on the ORIGINAL authenticated socket, including a
   * late response after timeout or DO reconstruction. This does not establish
   * external effect quiescence. Legacy unbound tickets remain blocking. */
  async reconcileReceiptDispatchReply(requestId: string, connectionId: string, status: number, body: string): Promise<boolean> {
    if (!RECEIPT_ADMISSION_OPERATION.test(connectionId) ||
        new TextEncoder().encode(body).byteLength > MAX_EDGE_RESPONSE_BODY_BYTES) return false;
    const rpcId=receiptDispatchReplyId(status,body);
    if (rpcId===undefined) return false;
    return this.finishBoundReceiptDispatch(requestId,{connectionId,rpcIdSha:await receiptDispatchRpcDigest(rpcId)});
  }

  private async finishBoundReceiptDispatch(requestId: string, binding: ReceiptDispatchBinding): Promise<boolean> {
    const transaction = this.transaction;
    if (!transaction || !RECEIPT_ADMISSION_OPERATION.test(requestId) || !validReceiptDispatchBinding(binding)) return false;
    const exactBinding={...binding};
    return transaction(async storage => {
      const tickets = await new EdgeAccountStore(storage, true).receiptDispatches();
      const ticket=tickets.find(item=>item.requestId===requestId);
      if (!ticket?.binding || ticket.binding.connectionId!==exactBinding.connectionId ||
          ticket.binding.rpcIdSha!==exactBinding.rpcIdSha) return false;
      await storage.put(RECEIPT_DISPATCH_KEY, tickets.filter(item => item.requestId !== requestId));
      return true;
    });
  }

  private async receiptDispatchesQuiescent(repositoryId: string, bindings: ReceiptAdmissionHold["bindings"]): Promise<boolean> {
    for (const ticket of await this.receiptDispatches()) {
      if (receiptDispatchOverlaps(ticket.scope, repositoryId, bindings)) return false;
      // The disjoint registration must still be the same: relocation cannot
      // erase an in-flight writer. Check again before proof and activation.
      const scope = ticket.scope!;
      const current = await this.resolveReceiptDispatchScope(scope.userId, scope.hostId, scope.workspaceId);
      if (JSON.stringify(current) !== JSON.stringify(scope)) return false;
    }
    return true;
  }

  /** Compare and acquire in the same durable transaction as the strict inventory.
   * Private authority only. A successful hold does not authorize migration. */
  async acquireReceiptAdmission(userId: string, repositoryId: string, operationId: string, inventoryRevision: string): Promise<boolean> {
    const transaction = this.transaction;
    if (!transaction || !RECEIPT_ADMISSION_OPERATION.test(operationId) || !RECEIPT_ADMISSION_SHA.test(inventoryRevision)) return false;
    return transaction(async storage => {
      const accounts = new EdgeAccountStore(storage, true);
      if (await storage.get<unknown>(RECEIPT_ADMISSION_ENROLLED_KEY) !== true) return false;
      if (await storage.get<unknown>(cancelledReceiptAdmissionKey(userId, operationId)) !== undefined) return false;
      const existing = await accounts.readAdmissionHold(userId);
      if (existing && (existing.repositoryId !== repositoryId || existing.operationId !== operationId ||
          existing.inventoryRevision !== inventoryRevision || existing.phase !== "held")) return false;
      const inventory = await accounts.readReceiptFenceInventoryDirect(userId, repositoryId);
      if (!inventory || inventory.revision !== inventoryRevision) return false;
      const bindings = inventory.materializations.map(item => ({ hostId: (item.deviceId ?? item.runtimeId)!,
        workspaceId: item.workspaceId, path: item.path, platform: item.platform }));
      if (!await accounts.receiptDispatchesQuiescent(repositoryId, bindings)) return false;
      if (!existing) await storage.put(receiptAdmissionKey(userId), {
        version: 1, ownerUserId: userId, repositoryId, operationId, inventoryRevision, phase: "held",
        bindings,
      } satisfies ReceiptAdmissionHold);
      return true;
    });
  }

  /** Exact read for recovery and for every source observation. Invalidated
   * inventory does not erase the durable activation phase. */
  async inspectReceiptAdmission(userId: string, repositoryId: string, operationId: string, inventoryRevision: string): Promise<{
    phase: ReceiptAdmissionHold["phase"] | "cancelled";
    inventory: { revision: string; materializations: StoredMaterialization[] } | null;
  } | null> {
    const transaction = this.transaction;
    if (!transaction || !RECEIPT_ADMISSION_OPERATION.test(operationId) || !RECEIPT_ADMISSION_SHA.test(inventoryRevision)) return null;
    return transaction(async storage => {
      const accounts = new EdgeAccountStore(storage, true);
      const hold = await accounts.readAdmissionHold(userId);
      if (!hold || hold.repositoryId !== repositoryId || hold.operationId !== operationId ||
          hold.inventoryRevision !== inventoryRevision) {
        const cancelled = await storage.get<unknown>(cancelledReceiptAdmissionKey(userId, operationId));
        return isRecord(cancelled) && cancelled.repositoryId === repositoryId && cancelled.inventoryRevision === inventoryRevision
          ? { phase: "cancelled", inventory: null } : null;
      }
      const inventory = await accounts.readReceiptFenceInventoryDirect(userId, repositoryId);
      const drained = await storage.get<unknown>(RECEIPT_ADMISSION_ENROLLED_KEY) === true &&
        await accounts.receiptDispatchesQuiescent(repositoryId, hold.bindings);
      return { phase: hold.phase, inventory: drained && inventory?.revision === inventoryRevision ? inventory : null };
    });
  }

  /** Keep new activation closed until an independent authority can prove
   * that pre-enrollment operations and their external effects have drained.
   * Empty tracked tickets and a hold do not establish this. Existing durable
   * activation state is still read for recovery and is never unlocked here. */
  async beginReceiptAdmissionActivation(
    _userId: string,
    _repositoryId: string,
    _operationId: string,
    _inventoryRevision: string,
  ): Promise<boolean> {
    return false;
  }

  /** Only a hold that has never started activation can be cancelled. No expiry,
   * automatic unlock, or success/uncertainty reconciliation is implied. */
  async cancelReceiptAdmission(userId: string, repositoryId: string, operationId: string, inventoryRevision: string): Promise<boolean> {
    const transaction = this.transaction;
    if (!transaction) return false;
    return transaction(async storage => {
      const accounts = new EdgeAccountStore(storage, true);
      const hold = await accounts.readAdmissionHold(userId);
      if (!hold || hold.repositoryId !== repositoryId || hold.operationId !== operationId ||
          hold.inventoryRevision !== inventoryRevision || hold.phase !== "held") return false;
      await storage.put(cancelledReceiptAdmissionKey(userId, operationId), { repositoryId, inventoryRevision });
      return storage.delete(receiptAdmissionKey(userId));
    });
  }

  async countUsers(): Promise<number> {
    return (await this.storage.get<string[]>(USER_IDS_KEY))?.length ?? 0;
  }

  async listUsers(): Promise<AccountUser[]> {
    const ids = (await this.storage.get<string[]>(USER_IDS_KEY)) ?? [];
    const users: AccountUser[] = [];
    for (const id of ids) {
      const user = await this.getUser(id);
      if (user) users.push(user);
    }
    return users;
  }

  async getUser(userId: string): Promise<AccountUser | null> {
    return EdgeAccountStore.readUser(this.storage, userId);
  }

  static async readUser(storage: Pick<AccountStorage, "get">, userId: string): Promise<AccountUser | null> {
    const value = await storage.get<unknown>(userKey(userId));
    return toAccountUser(value);
  }

  async findUserByName(displayName: string): Promise<AccountUser | null> {
    const normalizedName = normalizeName(displayName);
    if (!normalizedName) return null;
    const userId = await this.storage.get<string>(userNameKey(normalizedName));
    return userId ? this.getUser(userId) : null;
  }

  async createSingleUserIdentity(
    displayName: string,
    options: { id?: string; createdAt?: string } = {},
  ): Promise<AccountUser> {
    const normalizedName = normalizeName(displayName);
    if (!normalizedName || normalizedName.length > 200) throw new Error("User name is invalid.");
    const ids = (await this.storage.get<string[]>(USER_IDS_KEY)) ?? [];
    if (ids.length !== 0) throw new Error("Single-user identity already exists.");
    const id = options.id ?? prefixedId("usr");
    assertUserId(id);
    const createdAt = options.createdAt ?? new Date().toISOString();
    assertTimestamp(createdAt, "User creation timestamp");
    const user: AccountUser = {
      version: 2,
      id,
      displayName: displayName.trim(),
      normalizedName,
      createdAt,
    };
    await this.storage.put(userKey(user.id), user);
    await this.storage.put(userNameKey(normalizedName), user.id);
    await this.storage.put(USER_IDS_KEY, [user.id]);
    return user;
  }

  async migrateSingleUserIdentity(
    input: SingleUserIdentityMigrationInput,
    updateOwner?: (storage: AccountStorage, result: SingleUserIdentityMigrationResult) => Promise<void>,
  ): Promise<SingleUserIdentityMigrationResult> {
    const transaction = this.transaction;
    if (transaction) {
      return transaction(async (storage) => {
        const result = await new EdgeAccountStore(storage, true).migrateSingleUserIdentityDirect(input);
        await updateOwner?.(storage, result);
        return result;
      });
    }
    if (updateOwner) throw new Error("Canonical owner migration requires transaction support.");
    return this.migrateSingleUserIdentityDirect(input);
  }

  private async migrateSingleUserIdentityDirect(
    input: SingleUserIdentityMigrationInput,
  ): Promise<SingleUserIdentityMigrationResult> {
    assertUserId(input.fromUserId);
    assertUserId(input.toUser.id);
    if (input.fromUserId === input.toUser.id) throw new Error("Source and target user ids must differ.");
    const displayName = input.toUser.displayName.trim();
    const normalizedName = normalizeName(displayName);
    if (!normalizedName || normalizedName.length > 200) throw new Error("Target user name is invalid.");
    assertTimestamp(input.toUser.createdAt, "Target user creation timestamp");

    const ids = (await this.storage.get<string[]>(USER_IDS_KEY)) ?? [];
    if (ids.length === 1 && ids[0] === input.toUser.id) {
      const user = await this.getUser(input.toUser.id);
      if (!user ||
          user.displayName !== displayName ||
          user.createdAt !== input.toUser.createdAt ||
          await this.getUser(input.fromUserId)) {
        throw new Error("Existing single-user identity does not match the requested migration.");
      }
      const counts = await this.identityBindingCounts(user.id);
      return { user, ...counts, alreadyMigrated: true };
    }
    if (ids.length !== 1 || ids[0] !== input.fromUserId) {
      throw new Error("Single-user migration source does not match durable account state.");
    }

    const rawSource = await this.storage.get<unknown>(userKey(input.fromUserId));
    const source = readStoredUser(rawSource);
    if (!source || source.id !== input.fromUserId) throw new Error("Source user identity is unavailable.");
    if (await this.storage.get<unknown>(userKey(input.toUser.id))) {
      throw new Error("Target user identity already exists.");
    }
    const targetNameOwner = await this.storage.get<string>(userNameKey(normalizedName));
    if (targetNameOwner && targetNameOwner !== input.fromUserId) {
      throw new Error("Target user name already belongs to another identity.");
    }

    if (await this.readAdmissionHold(input.fromUserId)) throw new Error("Receipt admission is held.");
    const repositoryIds = (await this.storage.get<string[]>(userRepositoryIdsKey(input.fromUserId))) ?? [];
    const repositories: StoredRepository[] = [];
    const materializations: StoredMaterialization[] = [];
    for (const repositoryId of repositoryIds) {
      const repository = await this.storage.get<StoredRepository>(repositoryKey(repositoryId));
      if (!isRepository(repository) ||
          repository.ownerUserId !== input.fromUserId ||
          repository.visibility !== "private" ||
          repository.members.length !== 1 ||
          repository.members[0]?.userId !== input.fromUserId ||
          repository.members[0]?.role !== "owner") {
        throw new Error("Repository ownership is not compatible with single-user migration.");
      }
      repositories.push(repository);
      const materializationIds =
        (await this.storage.get<string[]>(repositoryMaterializationIdsKey(repositoryId))) ?? [];
      for (const materializationId of materializationIds) {
        const materialization =
          await this.storage.get<StoredMaterialization>(materializationKey(materializationId));
        if (!isMaterialization(materialization) ||
            materialization.repositoryId !== repositoryId ||
            materialization.userId !== input.fromUserId) {
          throw new Error("Repository materialization is not compatible with single-user migration.");
        }
        materializations.push(materialization);
      }
    }

    const deviceIds = (await this.storage.get<string[]>(userDeviceIdsKey(input.fromUserId))) ?? [];
    const devices: StoredDevice[] = [];
    for (const deviceId of deviceIds) {
      const device = await this.storage.get<StoredDevice>(deviceKey(deviceId));
      if (!isDevice(device) || device.userId !== input.fromUserId) {
        throw new Error("Device ownership is not compatible with single-user migration.");
      }
      devices.push(device);
    }

    const user: AccountUser = {
      version: 2,
      id: input.toUser.id,
      displayName,
      normalizedName,
      createdAt: input.toUser.createdAt,
    };

    await this.storage.put(userKey(user.id), user);
    await this.storage.put(userNameKey(user.normalizedName), user.id);
    await this.storage.put(userRepositoryIdsKey(user.id), [...repositoryIds]);
    await this.storage.put(userDeviceIdsKey(user.id), [...deviceIds]);

    for (const repository of repositories) {
      await this.storage.put(repositoryKey(repository.id), {
        ...repository,
        ownerUserId: user.id,
        visibility: "private",
        members: [{ userId: user.id, role: "owner" }],
      } satisfies StoredRepository);
    }
    for (const materialization of materializations) {
      await this.storage.put(materializationKey(materialization.id), {
        ...materialization,
        userId: user.id,
      } satisfies StoredMaterialization);
    }
    for (const device of devices) {
      await this.storage.put(deviceKey(device.id), {
        ...device,
        userId: user.id,
      } satisfies StoredDevice);
    }

    await this.storage.put(USER_IDS_KEY, [user.id]);
    if (source.normalizedName !== user.normalizedName) {
      const sourceNameOwner = await this.storage.get<string>(userNameKey(source.normalizedName));
      if (sourceNameOwner === input.fromUserId) await this.storage.delete(userNameKey(source.normalizedName));
    }
    await this.storage.delete(userRepositoryIdsKey(input.fromUserId));
    await this.storage.delete(userDeviceIdsKey(input.fromUserId));
    await this.storage.delete(userKey(input.fromUserId));

    return {
      user,
      repositoryCount: repositories.length,
      deviceCount: devices.length,
      materializationCount: materializations.length,
      alreadyMigrated: false,
    };
  }

  private async identityBindingCounts(userId: string): Promise<{
    repositoryCount: number;
    deviceCount: number;
    materializationCount: number;
  }> {
    const repositoryIds = (await this.storage.get<string[]>(userRepositoryIdsKey(userId))) ?? [];
    let materializationCount = 0;
    for (const repositoryId of repositoryIds) {
      materializationCount +=
        ((await this.storage.get<string[]>(repositoryMaterializationIdsKey(repositoryId))) ?? []).length;
    }
    const deviceCount = ((await this.storage.get<string[]>(userDeviceIdsKey(userId))) ?? []).length;
    return { repositoryCount: repositoryIds.length, deviceCount, materializationCount };
  }

  async listRepositories(userId: string): Promise<Array<{ repository: StoredRepository; role: RepositoryRole }>> {
    const ids = (await this.storage.get<string[]>(userRepositoryIdsKey(userId))) ?? [];
    const results: Array<{ repository: StoredRepository; role: RepositoryRole }> = [];
    for (const id of ids) {
      const repository = await this.storage.get<StoredRepository>(repositoryKey(id));
      if (!isRepository(repository)) continue;
      const role = roleFor(repository, userId);
      if (!role) continue;
      results.push({ repository, role });
    }
    return results.sort((left, right) => left.repository.name.localeCompare(right.repository.name));
  }

  async getRepositoryForUser(userId: string, repositoryId: string): Promise<{ repository: StoredRepository; role: RepositoryRole } | null> {
    const repository = await this.storage.get<StoredRepository>(repositoryKey(repositoryId));
    if (!isRepository(repository)) return null;
    const role = roleFor(repository, userId);
    return role ? { repository, role } : null;
  }

  async createRepository(userId: string, name: string, remoteUrls: string[] = []): Promise<StoredRepository> {
    const transaction = this.transaction;
    if (transaction) return transaction(storage => new EdgeAccountStore(storage, true).createRepository(userId, name, remoteUrls));
    if (remoteUrls.some(url => receiptOriginRepositoryMatches([url], "ifael/mcp-access-stack")) &&
        await this.readAdmissionHold(userId)) throw new Error("Receipt admission is held.");
    if (!(await this.getUser(userId))) throw new Error("User identity is unavailable.");
    const normalizedName = normalizeRepositoryName(name);
    if (!normalizedName) throw new Error("Repository name is invalid.");
    const ids = (await this.storage.get<string[]>(userRepositoryIdsKey(userId))) ?? [];
    if (ids.length >= MAX_REPOSITORIES_PER_USER) throw new Error("Repository limit reached.");
    for (const id of ids) {
      const existing = await this.storage.get<StoredRepository>(repositoryKey(id));
      if (isRepository(existing) && existing.ownerUserId === userId && existing.normalizedName === normalizedName) {
        throw new Error("A repository with this name already exists.");
      }
    }
    const now = new Date().toISOString();
    const repository: StoredRepository = {
      version: 1,
      id: prefixedId("repo"),
      ownerUserId: userId,
      name: name.trim(),
      normalizedName,
      visibility: "private",
      remoteUrls: normalizeRemoteUrls(remoteUrls),
      members: [{ userId, role: "owner" }],
      createdAt: now,
      updatedAt: now,
    };
    await this.storage.put(repositoryKey(repository.id), repository);
    await this.storage.put(userRepositoryIdsKey(userId), [...ids, repository.id]);
    return repository;
  }

  async renameOwnedRepository(
    userId: string,
    repositoryId: string,
    expectedName: string,
    targetName: string,
    dryRun = true,
  ): Promise<{ before: StoredRepository; after: StoredRepository }> {
    const normalizedName = normalizeRepositoryName(targetName);
    if (!normalizedName || targetName !== targetName.trim()) {
      throw new Error("Target repository name is invalid.");
    }
    const apply = async (storage: AccountStorage) => {
      const store = new EdgeAccountStore(storage);
      const access = await store.getRepositoryForUser(userId, repositoryId);
      if (!access || access.role !== "owner") {
        throw new Error("Repository is not owned by this user.");
      }
      const before = access.repository;
      if (before.name !== expectedName) {
        throw new Error("Repository name has changed; inspect its current identity.");
      }
      const existing = await store.listRepositories(userId);
      if (existing.some(({ repository }) => repository.id !== repositoryId && repository.normalizedName === normalizedName)) {
        throw new Error("A repository with this name already exists.");
      }
      const after = { ...before, name: targetName, normalizedName, updatedAt: new Date().toISOString() };
      if (!dryRun && after.name !== before.name) {
        await store.assertAdmissionOpen(before.ownerUserId, repositoryId);
        await storage.put(repositoryKey(repositoryId), after);
      }
      return { before, after };
    };
    if (dryRun) return apply(this.storage);
    const transaction = storageTransaction(this.storage);
    return transaction ? transaction(apply) : apply(this.storage);
  }

  async findMaterializationByDevicePath(
    userId: string,
    deviceId: string,
    materializationPath: string,
  ): Promise<{ repository: StoredRepository; role: RepositoryRole; materialization: StoredMaterialization } | null> {
    const repositories = await this.listRepositories(userId);
    for (const access of repositories) {
      const ids =
        (await this.storage.get<string[]>(repositoryMaterializationIdsKey(access.repository.id))) ?? [];
      for (const id of ids) {
        const materialization = await this.storage.get<StoredMaterialization>(materializationKey(id));
        if (!isMaterialization(materialization) ||
            materialization.userId !== userId ||
            materialization.deviceId !== deviceId ||
            materialization.repositoryId !== access.repository.id ||
            materializationPathKey(materialization.path, materialization.platform) !==
              materializationPathKey(materializationPath, materialization.platform)) continue;
        return { ...access, materialization };
      }
    }
    return null;
  }

  async deleteOwnedRepositoryIfUnmaterialized(
    userId: string,
    repositoryId: string,
  ): Promise<boolean> {
    const transaction = this.transaction;
    if (transaction) return transaction(storage => new EdgeAccountStore(storage, true).deleteOwnedRepositoryIfUnmaterialized(userId, repositoryId));
    const access = await this.getRepositoryForUser(userId, repositoryId);
    if (!access || access.role !== "owner" || access.repository.ownerUserId !== userId) return false;
    await this.assertAdmissionOpen(userId, repositoryId);

    const materializationIds =
      (await this.storage.get<string[]>(repositoryMaterializationIdsKey(repositoryId))) ?? [];
    for (const id of materializationIds) {
      const value = await this.storage.get<StoredMaterialization>(materializationKey(id));
      if (isMaterialization(value)) return false;
    }

    await removeValue(this.storage, userRepositoryIdsKey(userId), repositoryId);
    await this.storage.delete(repositoryMaterializationIdsKey(repositoryId));
    return this.storage.delete(repositoryKey(repositoryId));
  }

  /**
   * Internal lookup of a previously authorized record. A caller must supply
   * the principal from server authentication, never wire claims. This record
   * does not establish a live runtime binding or authorize dispatch.
   */
  async resolveActiveBrowserOnlyRegistration(
    principal: BrowserOnlyRegistrationPrincipal,
    registrationId: string,
  ): Promise<BrowserOnlyRegistration | null> {
    return this.withOwnedBrowserOnlyRegistration<BrowserOnlyRegistration | null>(
      principal, registrationId, null,
      (_storage, _key, record, now) => record.revokedAt === undefined && record.expiresAt > now ? record : null,
    );
  }

  /** On first structural preparation, mere presence (even corrupt/expired)
   * blocks bootstrap. This read must use the same transaction as the proposal.
   * Presence of the paired v2 envelope also blocks initial enrollment.
   */
  async hasNoBrowserOnlyGrantOrPin(registrationId: string): Promise<boolean> {
    if (registrationId.length !== 40 ||
        !/^brg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(registrationId)) return false;
    return await this.storage.get<unknown>(browserOnlyRegistrationKey(registrationId)) === undefined &&
      await this.storage.get<unknown>(browserOnlyPinKey(registrationId)) === undefined &&
      await this.storage.get<unknown>(pendingBrowserOnlyEnrollmentKey(registrationId)) === undefined;
  }

  /** Preserve the tombstone. There is intentionally no enrollment method. */
  async revokeBrowserOnlyRegistration(
    principal: BrowserOnlyRegistrationPrincipal,
    registrationId: string,
  ): Promise<boolean> {
    return this.withOwnedBrowserOnlyRegistration(principal, registrationId, false, async (storage, key, record, now) => {
      if (record.revokedAt !== undefined) return record.revokedAt <= now;
      if (record.expiresAt <= now) return false;
      await storage.put(key, { ...record, revokedAt: now } satisfies BrowserOnlyRegistration);
      return true;
    });
  }

  /** Read-only metadata of an existing pin. It is not key custody or host authentication. */
  async resolveActiveBrowserOnlyPin(
    principal: BrowserOnlyRegistrationPrincipal,
    registrationId: string,
  ): Promise<ActiveBrowserOnlyPin | null> {
    return this.withOwnedBrowserOnlyRegistration<ActiveBrowserOnlyPin | null>(
      principal, registrationId, null, async (storage, _key, registration) => {
        if (registration.revokedAt !== undefined) return null;
        const pin = readBrowserOnlyPin(await storage.get<unknown>(browserOnlyPinKey(registration.id)), registration);
        const now = new Date().toISOString();
        return pin && registration.expiresAt > now && pin.expiresAt > now ? pin : null;
      },
    );
  }

  /**
   * Consumes an already recorded attempt after managed verification. The
   * server owns the binding and time window, including the verified proof's
   * signed expiry. Consumption grants no authority to admit or dispatch.
   */
  async consumeVerifiedBrowserOnlyChallenge(
    principal: BrowserOnlyRegistrationPrincipal,
    attested: VerifiedBrowserOnlyChallenge | null,
    signedDeadlineMs: number,
  ): Promise<boolean> {
    if (!Number.isSafeInteger(signedDeadlineMs) || signedDeadlineMs <= 0 || signedDeadlineMs > 8_640_000_000_000_000 ||
        !attested || attested.state !== "verified" || attested.purpose !== "browser-only" ||
        typeof attested.attemptId !== "string" || attested.attemptId.length !== 40 ||
        !/^bca_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(attested.attemptId) ||
        typeof attested.keyFingerprint !== "string" || !/^[0-9a-f]{64}$/u.test(attested.keyFingerprint) ||
        !Number.isSafeInteger(attested.keyVersion) || attested.keyVersion <= 0 ||
        typeof attested.audience !== "string" || !attested.audience || attested.audience.length > 512 ||
        !readBrowserRuntimeAffinity({ version: 3, runtimeId: attested.runtimeId, browserEpoch: attested.browserEpoch }) ||
        !Number.isSafeInteger(attested.connectionGeneration) || attested.connectionGeneration <= 0) return false;

    const observed = { ...attested };
    const validUntil = await this.withOwnedBrowserOnlyRegistration<number | null>(
      principal, observed.registrationId, null, async (storage, _registrationKey, registration) => {
        if (registration.revokedAt !== undefined || registration.ownerUserId !== observed.ownerUserId) return null;
        const key = `account:browser-only-challenge:v1:${observed.attemptId}`;
        const pending = readPendingBrowserOnlyChallenge(await storage.get<unknown>(key), observed);
        if (!pending) return null;
        const pin = readBrowserOnlyPin(await storage.get<unknown>(browserOnlyPinKey(registration.id)), registration);
        if (!pin || pin.keyFingerprint !== observed.keyFingerprint || pin.keyVersion !== observed.keyVersion ||
            pin.audience !== observed.audience) return null;
        const now = new Date();
        const consumedAt = now.toISOString();
        const deadlineMs = Math.min(
          signedDeadlineMs, Date.parse(pending.expiresAt), Date.parse(registration.expiresAt), Date.parse(pin.expiresAt),
        );
        if (pending.issuedAt > consumedAt || !Number.isFinite(deadlineMs) || now.getTime() >= deadlineMs) return null;
        // The verified signed deadline, grant, challenge and current pin share
        // the same transaction as the one-use marker. No external work occurs here.
        await storage.put(key, { ...pending, consumedAt });
        return deadlineMs;
      },
    );
    // A commit that outlives its deadline may consume the attempt but cannot
    // report a usable result. External dispatch would require its own fence.
    return validUntil !== null && Date.now() < validUntil;
  }

  private async withOwnedBrowserOnlyRegistration<T>(
    principal: BrowserOnlyRegistrationPrincipal,
    registrationId: string,
    denied: T,
    check: (storage: AccountStorage, key: string, record: BrowserOnlyRegistration, now: string) => T | Promise<T>,
  ): Promise<T> {
    try {
      const ownerId = principal?.userId;
      if (principal?.ownerScope !== "owner" || typeof ownerId !== "string" || ownerId.length !== 40 ||
          typeof registrationId !== "string" || registrationId.length !== 40 ||
          !/^brg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(registrationId)) return denied;
      assertUserId(ownerId);
      const transaction = this.transaction;
      if (!transaction) return denied;
      return await transaction(async storage => {
        const user = await new EdgeAccountStore(storage, true).getUser(ownerId);
        if (user?.id !== ownerId) return denied;
        const key = browserOnlyRegistrationKey(registrationId);
        const record = readBrowserOnlyRegistration(await storage.get<unknown>(key), registrationId, ownerId);
        return record ? check(storage, key, record, new Date().toISOString()) : denied;
      });
    } catch {
      return denied;
    }
  }

  async registerDevice(
    userId: string,
    input: { deviceId?: string; displayName: string; platform: StoredDevice["platform"] },
  ): Promise<StoredDevice> {
    const transaction = this.transaction;
    if (transaction) return transaction(storage => new EdgeAccountStore(storage, true).registerDevice(userId, input));
    if (!(await this.getUser(userId))) throw new Error("User identity is unavailable.");
    const displayName = input.displayName.trim();
    if (!displayName || displayName.length > 200) throw new Error("Device name is invalid.");
    if (input.deviceId) {
      const existing = await this.storage.get<StoredDevice>(deviceKey(input.deviceId));
      if (!isDevice(existing) || existing.userId !== userId || existing.revokedAt) {
        throw new Error("Device is not authorized.");
      }
      if (existing.platform !== input.platform && (await this.readAdmissionHold(userId))?.bindings.some(binding => binding.hostId === existing.id)) {
        throw new Error("Receipt admission is held.");
      }
      const updated: StoredDevice = {
        ...existing,
        displayName,
        platform: input.platform,
        lastSeenAt: new Date().toISOString(),
      };
      await this.storage.put(deviceKey(existing.id), updated);
      return updated;
    }
    const ids = (await this.storage.get<string[]>(userDeviceIdsKey(userId))) ?? [];
    if (ids.length >= MAX_DEVICES_PER_USER) throw new Error("Device limit reached.");
    const now = new Date().toISOString();
    const device: StoredDevice = {
      version: 1,
      id: prefixedId("dev"),
      userId,
      displayName,
      platform: input.platform,
      createdAt: now,
      lastSeenAt: now,
    };
    await this.storage.put(deviceKey(device.id), device);
    await this.storage.put(userDeviceIdsKey(userId), [...ids, device.id]);
    return device;
  }

  async touchDevice(userId: string, deviceId: string): Promise<StoredDevice | null> {
    const transaction = this.transaction;
    if (transaction) return transaction(storage => new EdgeAccountStore(storage, true).touchDevice(userId, deviceId));
    const device = await this.storage.get<StoredDevice>(deviceKey(deviceId));
    if (!isDevice(device) || device.userId !== userId || device.revokedAt) return null;
    const updated = { ...device, lastSeenAt: new Date().toISOString() };
    await this.storage.put(deviceKey(deviceId), updated);
    return updated;
  }

  async getActiveDeviceForUser(
    userId: string,
    deviceId: string,
  ): Promise<StoredDevice | null> {
    const device = await this.storage.get<StoredDevice>(deviceKey(deviceId));
    return isDevice(device) && device.userId === userId && !device.revokedAt
      ? device
      : null;
  }

  async listDevices(userId: string): Promise<StoredDevice[]> {
    const ids = (await this.storage.get<string[]>(userDeviceIdsKey(userId))) ?? [];
    const devices: StoredDevice[] = [];
    for (const id of ids) {
      const device = await this.storage.get<StoredDevice>(deviceKey(id));
      if (isDevice(device)) devices.push(device);
    }
    return devices.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  async revokeDevice(userId: string, deviceId: string): Promise<StoredDevice | null> {
    const transaction = this.transaction;
    if (transaction) return transaction(storage => new EdgeAccountStore(storage, true).revokeDevice(userId, deviceId));
    const device = await this.storage.get<StoredDevice>(deviceKey(deviceId));
    if (!isDevice(device) || device.userId !== userId) return null;
    const revoked: StoredDevice = { ...device, revokedAt: device.revokedAt ?? new Date().toISOString() };
    await this.storage.put(deviceKey(deviceId), revoked);
    return revoked;
  }

  async upsertMaterialization(
    userId: string,
    deviceId: string,
    input: MaterializationUpsertInput,
  ): Promise<StoredMaterialization> {
    return this.saveDeviceMaterialization(userId, deviceId, input, false);
  }

  /** Only for an already registered socket reannouncing the same device. */
  async reannounceMaterialization(
    userId: string,
    deviceId: string,
    input: Omit<MaterializationUpsertInput, "id">,
  ): Promise<StoredMaterialization> {
    return this.saveDeviceMaterialization(userId, deviceId, input, true);
  }

  private async saveDeviceMaterialization(
    userId: string,
    deviceId: string,
    input: MaterializationUpsertInput,
    reannouncing: boolean,
  ): Promise<StoredMaterialization> {
    const transaction = this.transaction;
    if (transaction) {
      return transaction(storage =>
        new EdgeAccountStore(storage, true).saveDeviceMaterialization(userId, deviceId, input, reannouncing));
    }
    if (reannouncing && !this.inTransaction) throw new Error("Materialization reannouncement requires transactional storage.");
    const repositoryAccess = await this.getRepositoryForUser(userId, input.repositoryId);
    if (!repositoryAccess) throw new Error("Repository is not authorized for this user.");
    const ownerUserId = repositoryAccess.repository.ownerUserId;
    const candidate = { ...input, hostId: deviceId };
    if (!reannouncing) await this.assertAdmissionOpen(ownerUserId, input.repositoryId, candidate);
    const device = await this.storage.get<StoredDevice>(deviceKey(deviceId));
    if (!isDevice(device) || device.id !== deviceId || device.userId !== userId || device.revokedAt) {
      throw new Error("Device is not authorized.");
    }

    const ids = (await this.storage.get<string[]>(repositoryMaterializationIdsKey(input.repositoryId))) ?? [];
    let existing: StoredMaterialization | undefined;
    if (input.id) {
      existing = await this.storage.get<StoredMaterialization>(materializationKey(input.id));
      if (!existing || !ids.includes(input.id) || existing.id !== input.id) {
        throw new Error("Materialization identity does not match the requested binding.");
      }
    } else {
      existing = await findMaterialization(this.storage, ids, deviceId, input.workspaceId);
    }
    if (existing && (!isMaterialization(existing) || existing.userId !== userId ||
        existing.repositoryId !== input.repositoryId || existing.deviceId !== deviceId ||
        existing.runtimeId !== undefined)) {
      throw new Error("Materialization identity does not match the requested binding.");
    }
    if (reannouncing) {
      // An exact announcement is a read, not an inventory mutation. Explicit
      // upserts may precede a host-side write and never take this return path.
      if (existing && existing.workspaceId === input.workspaceId &&
          existing.path === input.path && existing.platform === input.platform) return existing;
      if (existing) await this.assertAdmissionOpen(ownerUserId, input.repositoryId, { ...existing, hostId: deviceId });
      await this.assertAdmissionOpen(ownerUserId, input.repositoryId, candidate);
    }
    if (!existing && ids.length >= MAX_MATERIALIZATIONS_PER_REPOSITORY) throw new Error("Materialization limit reached.");
    const materialization: StoredMaterialization = {
      version: 1,
      id: existing?.id ?? prefixedId("mat"),
      repositoryId: input.repositoryId,
      userId,
      deviceId,
      workspaceId: input.workspaceId,
      path: input.path,
      platform: input.platform,
      updatedAt: new Date().toISOString(),
    };
    await this.storage.put(materializationKey(materialization.id), materialization);
    if (!ids.includes(materialization.id)) {
      await this.storage.put(repositoryMaterializationIdsKey(input.repositoryId), [...ids, materialization.id]);
    }
    return materialization;
  }

  async upsertRuntimeMaterialization(
    userId: string,
    runtimeId: string,
    input: MaterializationUpsertInput,
  ): Promise<StoredMaterialization> {
    const transaction = this.transaction;
    if (transaction) return transaction(storage => new EdgeAccountStore(storage, true).upsertRuntimeMaterialization(userId, runtimeId, input));
    const repositoryAccess = await this.getRepositoryForUser(userId, input.repositoryId);
    if (!repositoryAccess) throw new Error("Repository is not authorized for this user.");
    await this.assertAdmissionOpen(repositoryAccess.repository.ownerUserId, input.repositoryId, { ...input, hostId: runtimeId });
    if (!/^rt_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(runtimeId)) {
      throw new Error("Runtime id is invalid.");
    }

    const ids = (await this.storage.get<string[]>(repositoryMaterializationIdsKey(input.repositoryId))) ?? [];
    let existing: StoredMaterialization | undefined;
    if (input.id) {
      existing = await this.storage.get<StoredMaterialization>(materializationKey(input.id));
      if (!existing || !ids.includes(input.id) || existing.id !== input.id) {
        throw new Error("Materialization identity does not match the requested binding.");
      }
    } else {
      existing = await findRuntimeMaterialization(this.storage, ids, runtimeId, input.workspaceId);
    }
    if (existing && (!isMaterialization(existing) || existing.userId !== userId ||
        existing.repositoryId !== input.repositoryId || existing.runtimeId !== runtimeId ||
        existing.deviceId !== undefined)) {
      throw new Error("Materialization identity does not match the requested binding.");
    }
    if (!existing && ids.length >= MAX_MATERIALIZATIONS_PER_REPOSITORY) throw new Error("Materialization limit reached.");
    const materialization: StoredMaterialization = {
      version: 1,
      id: existing?.id ?? prefixedId("mat"),
      repositoryId: input.repositoryId,
      userId,
      runtimeId,
      workspaceId: input.workspaceId,
      path: input.path,
      platform: input.platform,
      updatedAt: new Date().toISOString(),
    };
    await this.storage.put(materializationKey(materialization.id), materialization);
    if (!ids.includes(materialization.id)) {
      await this.storage.put(repositoryMaterializationIdsKey(input.repositoryId), [...ids, materialization.id]);
    }
    return materialization;
  }

  async primaryAdoptionRepository(userId: string, repositoryId: string): Promise<StoredRepository | null> {
    const access = await this.getRepositoryForUser(userId, repositoryId);
    if (access?.role !== "owner" || access.repository.normalizedName !== "mcp-access-stack") return null;
    const urls = access.repository.remoteUrls;
    return urls?.length && urls.every(url => receiptOriginRepositoryMatches([url], "ifael/mcp-access-stack"))
      ? access.repository
      : null;
  }

  /** Caller holds the primary connector observation and a storage transaction. */
  async adoptPrimaryMaterialization(
    userId: string,
    runtimeId: string,
    repositoryId: string,
    path: string,
  ): Promise<StoredMaterialization> {
    const transaction = this.transaction;
    if (transaction) return transaction(storage => new EdgeAccountStore(storage, true).adoptPrimaryMaterialization(userId, runtimeId, repositoryId, path));
    const workspaceId = "mcp-access-stack";
    if (!await this.primaryAdoptionRepository(userId, repositoryId) ||
        !path.startsWith("/") || path.length > 4096 || /[\u0000\r\n]/u.test(path) ||
        path.slice(1).split("/").some(part => !part || part === "." || part === "..")) {
      throw new Error("Canonical primary adoption is not authorized.");
    }
    const existing = (await this.listMaterializations(userId, repositoryId)).filter(item =>
      item.runtimeId === runtimeId || item.workspaceId === workspaceId);
    if (existing.length !== 0) {
      const entry = existing[0]!;
      if (existing.length === 1 && entry.userId === userId && entry.runtimeId === runtimeId &&
          entry.workspaceId === workspaceId && entry.path === path && entry.platform === "linux") return entry;
      throw new Error("The canonical primary checkout conflicts with an existing materialization.");
    }
    for (const { repository } of await this.listRepositories(userId)) {
      if (repository.id !== repositoryId && (await this.listMaterializations(userId, repository.id)).some(
        item => item.workspaceId === workspaceId && item.runtimeId === runtimeId,
      )) throw new Error("The canonical workspace is already bound to another repository.");
    }
    return this.upsertRuntimeMaterialization(userId, runtimeId, { repositoryId, workspaceId, path, platform: "linux" });
  }

  async listMaterializations(userId: string, repositoryId: string): Promise<StoredMaterialization[]> {
    if (!(await this.getRepositoryForUser(userId, repositoryId))) return [];
    const ids = (await this.storage.get<string[]>(repositoryMaterializationIdsKey(repositoryId))) ?? [];
    const values: StoredMaterialization[] = [];
    for (const id of ids) {
      const value = await this.storage.get<StoredMaterialization>(materializationKey(id));
      if (isMaterialization(value)) values.push(value);
    }
    return values;
  }

  /** Strict owner-scoped inventory for receipt admission. A missing or invalid
   * entry is NOT an absent writer. The revision is an observation, not a lock. */
  async readReceiptFenceInventory(userId: string, repositoryId: string): Promise<{
    revision: string; materializations: StoredMaterialization[];
  } | null> {
    const transaction = this.transaction;
    if (!transaction) return null;
    return transaction(storage => new EdgeAccountStore(storage, true).readReceiptFenceInventoryDirect(userId, repositoryId));
  }

  private async readReceiptFenceInventoryDirect(userId: string, repositoryId: string): Promise<{
    revision: string; materializations: StoredMaterialization[];
  } | null> {
      const storage = this.storage;
      const repository = await this.primaryAdoptionRepository(userId, repositoryId);
      if (!repository || repository.ownerUserId !== userId) return null;
      const repositoryIds = await storage.get<unknown>(userRepositoryIdsKey(userId));
      if (!Array.isArray(repositoryIds) || !repositoryIds.includes(repositoryId) ||
          repositoryIds.length > MAX_REPOSITORIES_PER_USER || new Set(repositoryIds).size !== repositoryIds.length) return null;
      for (const id of repositoryIds) {
        if (typeof id !== "string") return null;
        const other = await storage.get<unknown>(repositoryKey(id));
        if (!isRepository(other) || other.id !== id || !roleFor(other, userId)) return null;
        if (id !== repositoryId && other.remoteUrls?.some(url => receiptOriginRepositoryMatches([url], "ifael/mcp-access-stack"))) return null;
      }
      const ids = await storage.get<unknown>(repositoryMaterializationIdsKey(repositoryId));
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_MATERIALIZATIONS_PER_REPOSITORY ||
          new Set(ids).size !== ids.length) return null;
      const materials: StoredMaterialization[] = [];
      const bindings = new Set<string>();
      for (const id of ids) {
        if (typeof id !== "string" || !/^mat_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id)) return null;
        const item = await storage.get<unknown>(materializationKey(id));
        if (!isMaterialization(item) || item.id !== id || item.userId !== userId ||
            item.repositoryId !== repositoryId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u.test(item.workspaceId) ||
            !item.path || item.path.length > 4096 || /[\u0000\r\n]/u.test(item.path) ||
            !["linux", "windows", "macos"].includes(item.platform)) return null;
        if (item.deviceId) {
          const device = await this.getActiveDeviceForUser(userId, item.deviceId);
          if (!device || device.platform !== item.platform) return null;
        } else if (!item.runtimeId || !/^rt_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(item.runtimeId) || item.platform !== "linux") {
          return null;
        }
        const binding = JSON.stringify([item.deviceId ?? item.runtimeId, item.workspaceId]);
        if (bindings.has(binding)) return null;
        bindings.add(binding);
        materials.push(item);
      }
      // An existing registration under another repository cannot alias a held
      // workspace or path on the same host, even if its remote label differs.
      for (const id of repositoryIds) {
        if (id === repositoryId) continue;
        const otherIds = await storage.get<unknown>(repositoryMaterializationIdsKey(id));
        if (otherIds === undefined) continue;
        if (!Array.isArray(otherIds) || otherIds.length > MAX_MATERIALIZATIONS_PER_REPOSITORY ||
            new Set(otherIds).size !== otherIds.length) return null;
        for (const otherId of otherIds) {
          if (typeof otherId !== "string") return null;
          const other = await storage.get<unknown>(materializationKey(otherId));
          if (!isMaterialization(other) || other.id !== otherId || other.repositoryId !== id) return null;
          if (materials.some(item => (item.deviceId ?? item.runtimeId) === (other.deviceId ?? other.runtimeId) &&
              (item.workspaceId === other.workspaceId ||
               materializationPathKey(item.path, item.platform) === materializationPathKey(other.path, item.platform)))) return null;
        }
      }
      materials.sort((a,b) => a.id.localeCompare(b.id));
      const revisionBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([
        "receipt-fence-inventory-v1", userId, repositoryId, repository.remoteUrls,
        materials.map(item => [item.id, item.deviceId, item.runtimeId, item.workspaceId, item.path, item.platform, item.updatedAt]),
      ])));
      const revision = Array.from(new Uint8Array(revisionBytes), byte => byte.toString(16).padStart(2,"0")).join("");
      return { revision, materializations: materials };
  }

  async reconcileDeviceMaterializations(
    userId: string,
    deviceId: string,
    desired: MaterializationUpsertInput[],
  ): Promise<StoredMaterialization[]> {
    const transaction = this.transaction;
    if (transaction) return transaction(storage => new EdgeAccountStore(storage, true).reconcileDeviceMaterializations(userId, deviceId, desired));
    const device = await this.storage.get<StoredDevice>(deviceKey(deviceId));
    if (!isDevice(device) || device.userId !== userId || device.revokedAt) {
      throw new Error("Device is not authorized.");
    }

    const desiredKeys = new Set<string>();
    for (const input of desired) {
      const key = materializationIdentityKey(input.repositoryId, input.workspaceId);
      if (desiredKeys.has(key)) {
        throw new Error("Duplicate repository materialization announcement.");
      }
      desiredKeys.add(key);
      if (!(await this.getRepositoryForUser(userId, input.repositoryId))) {
        throw new Error("Repository is not authorized for this user.");
      }
    }

    const repositories = await this.listRepositories(userId);
    for (const { repository } of repositories) {
      const current = await this.listMaterializations(userId, repository.id);
      for (const materialization of current) {
        if (materialization.deviceId !== deviceId) continue;
        const key = materializationIdentityKey(
          materialization.repositoryId,
          materialization.workspaceId,
        );
        if (!desiredKeys.has(key)) {
          await this.deleteMaterialization(
            userId,
            materialization.repositoryId,
            materialization.id,
          );
        }
      }
    }

    const reconciled: StoredMaterialization[] = [];
    for (const input of desired) {
      reconciled.push(await this.upsertMaterialization(userId, deviceId, input));
    }
    return reconciled;
  }

  async deleteMaterialization(
    userId: string,
    repositoryId: string,
    materializationId: string,
  ): Promise<boolean> {
    const transaction = this.transaction;
    if (transaction) return transaction(storage => new EdgeAccountStore(storage, true).deleteMaterialization(userId, repositoryId, materializationId));
    const access = await this.getRepositoryForUser(userId, repositoryId);
    if (!access) return false;
    await this.assertAdmissionOpen(access.repository.ownerUserId, repositoryId);
    const value = await this.storage.get<StoredMaterialization>(
      materializationKey(materializationId),
    );
    if (!isMaterialization(value) ||
        value.userId !== userId ||
        value.repositoryId !== repositoryId) {
      return false;
    }
    await this.storage.delete(materializationKey(materializationId));
    await removeValue(
      this.storage,
      repositoryMaterializationIdsKey(repositoryId),
      materializationId,
    );
    return true;
  }
}

function prefixedId(prefix: "usr" | "repo" | "dev" | "mat"): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

function storageTransaction(
  storage: AccountStorage,
): (<T>(closure: (transaction: AccountStorage) => Promise<T>) => Promise<T>) | null {
  const transaction = (storage as { transaction?: unknown }).transaction;
  if (typeof transaction !== "function") return null;
  return transaction.bind(storage) as
    <T>(closure: (transaction: AccountStorage) => Promise<T>) => Promise<T>;
}

function isCanonicalRegistrationDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString() === value;
}

function readBrowserOnlyRegistration(
  value: unknown,
  registrationId: string,
  ownerId: string,
): BrowserOnlyRegistration | null {
  if (!isRecord(value) || value.version !== 1 || value.id !== registrationId ||
      value.ownerUserId !== ownerId || value.routeClass !== "browser-only" ||
      !isCanonicalRegistrationDate(value.expiresAt) ||
      Object.keys(value).some(key => !["version", "id", "ownerUserId", "routeClass", "expiresAt", "revokedAt"].includes(key))) {
    return null;
  }
  const record = { version: 1, id: registrationId, ownerUserId: ownerId, routeClass: "browser-only", expiresAt: value.expiresAt } as const;
  if (!Object.hasOwn(value, "revokedAt")) return record;
  return isCanonicalRegistrationDate(value.revokedAt) && value.revokedAt < record.expiresAt
    ? { ...record, revokedAt: value.revokedAt }
    : null;
}

function browserOnlyRegistrationKey(registrationId: string): string {
  return `account:browser-only-registration:v1:${registrationId}`;
}

/** This versioned key stores only a pending pair, never v1 runtime authority. */
export function pendingBrowserOnlyEnrollmentKey(registrationId: string): string {
  return `account:browser-only-enrollment:v2:${registrationId}`;
}

function browserOnlyPinKey(registrationId: string): string {
  return `account:browser-only-pin:v1:${registrationId}`;
}

function readBrowserOnlyPin(value: unknown, registration: BrowserOnlyRegistration): ActiveBrowserOnlyPin | null {
  if (!isRecord(value) || value.version !== 1 || value.registrationId !== registration.id ||
      value.ownerUserId !== registration.ownerUserId || value.purpose !== "browser-only" ||
      Object.hasOwn(value, "revokedAt") ||
      Object.keys(value).some(key => !ACTIVE_BROWSER_ONLY_PIN_FIELDS.has(key)) ||
      typeof value.keyFingerprint !== "string" || value.keyFingerprint.length !== 64 ||
      !/^[0-9a-f]{64}$/u.test(value.keyFingerprint) ||
      typeof value.keyVersion !== "number" || !Number.isSafeInteger(value.keyVersion) || value.keyVersion <= 0 ||
      typeof value.audience !== "string" || !value.audience || value.audience.length > 512 ||
      !isCanonicalRegistrationDate(value.expiresAt)) return null;
  return {
    version: 1, registrationId: registration.id, ownerUserId: registration.ownerUserId, purpose: "browser-only",
    keyFingerprint: value.keyFingerprint, keyVersion: value.keyVersion, audience: value.audience, expiresAt: value.expiresAt,
  };
}

function readPendingBrowserOnlyChallenge(
  value: unknown,
  attested: VerifiedBrowserOnlyChallenge,
): PendingBrowserOnlyChallenge | null {
  if (!isRecord(value) || value.version !== 1 ||
      Object.hasOwn(value, "consumedAt") ||
      Object.keys(value).some(key => !BROWSER_CHALLENGE_FIELDS.has(key)) ||
      !isCanonicalRegistrationDate(value.issuedAt) || !isCanonicalRegistrationDate(value.expiresAt) ||
      value.issuedAt >= value.expiresAt ||
      BROWSER_CHALLENGE_BINDING_FIELDS.some(key => value[key] !== attested[key])) return null;
  return value as PendingBrowserOnlyChallenge;
}

function normalizeName(value: string): string {
  return value.trim().normalize("NFKC").toLocaleLowerCase("en-US");
}

function normalizeRepositoryName(value: string): string {
  const normalized = normalizeName(value);
  if (!normalized || normalized.length > 200 || /[\0\r\n/\\]/u.test(normalized)) return "";
  return normalized;
}

function materializationIdentityKey(
  repositoryId: string,
  workspaceId: string,
): string {
  return `${repositoryId}\u0000${workspaceId}`;
}

function userKey(id: string): string { return `account:user:${id}`; }
function userNameKey(normalized: string): string { return `account:user-name:${normalized}`; }
function userRepositoryIdsKey(userId: string): string { return `account:user-repositories:${userId}`; }
function repositoryKey(id: string): string { return `account:repository:${id}`; }
function userDeviceIdsKey(userId: string): string { return `account:user-devices:${userId}`; }
function deviceKey(id: string): string { return `account:device:${id}`; }
function repositoryMaterializationIdsKey(repositoryId: string): string { return `account:repository-materializations:${repositoryId}`; }
function materializationKey(id: string): string { return `account:materialization:${id}`; }

function roleFor(repository: StoredRepository, userId: string): RepositoryRole | null {
  return repository.ownerUserId === userId ? "owner" : null;
}

function readStoredUser(value: unknown): AccountUser | LegacyAccountUser | null {
  if (!isRecord(value) ||
      typeof value.id !== "string" ||
      typeof value.displayName !== "string" ||
      typeof value.normalizedName !== "string" ||
      typeof value.createdAt !== "string") {
    return null;
  }
  if (value.version === 2) {
    return {
      version: 2,
      id: value.id,
      displayName: value.displayName,
      normalizedName: value.normalizedName,
      createdAt: value.createdAt,
    };
  }
  if (value.version === 1 &&
      typeof value.passwordSalt === "string" &&
      typeof value.passwordVerifier === "string") {
    return value as LegacyAccountUser;
  }
  return null;
}

function toAccountUser(value: unknown): AccountUser | null {
  const stored = readStoredUser(value);
  return stored
    ? {
        version: 2,
        id: stored.id,
        displayName: stored.displayName,
        normalizedName: stored.normalizedName,
        createdAt: stored.createdAt,
      }
    : null;
}

function isRepository(value: unknown): value is StoredRepository {
  return isRecord(value) && value.version === 1 && typeof value.id === "string" &&
    typeof value.ownerUserId === "string" && typeof value.name === "string" &&
    typeof value.normalizedName === "string" && (value.visibility === "private" || value.visibility === "shared") &&
    (value.remoteUrls === undefined || (Array.isArray(value.remoteUrls) && value.remoteUrls.every((entry) => typeof entry === "string"))) &&
    Array.isArray(value.members) && typeof value.createdAt === "string" && typeof value.updatedAt === "string";
}

function isDevice(value: unknown): value is StoredDevice {
  return isRecord(value) && value.version === 1 && typeof value.id === "string" &&
    typeof value.userId === "string" && typeof value.displayName === "string" &&
    typeof value.platform === "string" && typeof value.createdAt === "string";
}

function isMaterialization(value: unknown): value is StoredMaterialization {
  if (!isRecord(value) || value.version !== 1 || typeof value.id !== "string" ||
      typeof value.repositoryId !== "string" || typeof value.userId !== "string" ||
      typeof value.workspaceId !== "string" || typeof value.path !== "string" ||
      typeof value.platform !== "string" || typeof value.updatedAt !== "string") {
    return false;
  }
  const hasDevice = typeof value.deviceId === "string";
  const hasRuntime = typeof value.runtimeId === "string";
  return hasDevice !== hasRuntime;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertUserId(value: string): void {
  if (!/^usr_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)) {
    throw new Error("User id is invalid.");
  }
}

function assertTimestamp(value: string, label: string): void {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value) ||
      Number.isNaN(Date.parse(value))) {
    throw new Error(`${label} is invalid.`);
  }
}

function receiptDispatchOverlaps(scope: ReceiptDispatchScope | null, repositoryId: string,
  bindings: ReceiptAdmissionHold["bindings"]): boolean {
  if (!scope || scope.repositoryId === repositoryId) return true;
  return bindings.some(binding => {
    if (binding.hostId !== scope.hostId) return false;
    if (binding.workspaceId === scope.workspaceId || binding.platform !== scope.platform) return true;
    const left = materializationPathKey(binding.path, binding.platform).replace(/\/+$/u, "");
    const right = materializationPathKey(scope.path, binding.platform).replace(/\/+$/u, "");
    return left === right || left.startsWith(right + "/") || right.startsWith(left + "/");
  });
}

function materializationPathKey(value: string, platform: StoredMaterialization["platform"]): string {
  return platform === "windows"
    ? value.replaceAll("\\", "/").replace(/\/+$/u, "").toLocaleLowerCase("en-US")
    : value;
}

function normalizeRemoteUrls(values: string[]): string[] {
  const normalized = values
    .map((value) => value.trim())
    .filter((value) => value.length > 0 && value.length <= 4096 && !/[\0\r\n]/u.test(value));
  return [...new Set(normalized)].slice(0, 32);
}

async function removeValue(storage: AccountStorage, key: string, value: string): Promise<void> {
  const values = (await storage.get<string[]>(key)) ?? [];
  if (!values.includes(value)) return;
  await storage.put(key, values.filter((entry) => entry !== value));
}

async function findMaterialization(
  storage: AccountStorage,
  ids: string[],
  deviceId: string,
  workspaceId: string,
): Promise<StoredMaterialization | undefined> {
  for (const id of ids) {
    const value = await storage.get<StoredMaterialization>(materializationKey(id));
    if (isMaterialization(value) && value.deviceId === deviceId && value.workspaceId === workspaceId) {
      if (value.id !== id) throw new Error("Materialization identity does not match the requested binding.");
      return value;
    }
  }
  return undefined;
}

async function findRuntimeMaterialization(
  storage: AccountStorage,
  ids: string[],
  runtimeId: string,
  workspaceId: string,
): Promise<StoredMaterialization | undefined> {
  for (const id of ids) {
    const value = await storage.get<StoredMaterialization>(materializationKey(id));
    if (isMaterialization(value) && value.runtimeId === runtimeId && value.workspaceId === workspaceId) return value;
  }
  return undefined;
}
