import { EdgeAccountStore, type AccountStorage, type SingleUserIdentityMigrationInput,
  type SingleUserIdentityMigrationResult } from "./account-store.js";
import { EdgeOwnerOAuth as SharedEdgeOwnerOAuth } from "@mcp-access-stack/mcp-owner-auth";
import type { EdgeOwnerOAuthConfig, OwnerOAuthAuthorityMutation, OwnerOAuthStorage } from "@mcp-access-stack/mcp-owner-auth";

export type { EdgeOwnerOAuthConfig, OwnerOAuthAuthorityMutation, OwnerOAuthStorage } from "@mcp-access-stack/mcp-owner-auth";

export class EdgeOwnerOAuth extends SharedEdgeOwnerOAuth {
  private readonly edgeAccounts: EdgeAccountStore;

  constructor(storage: OwnerOAuthStorage, private readonly edgeConfig: EdgeOwnerOAuthConfig,
    authorityMutation?: OwnerOAuthAuthorityMutation) {
    const accounts = new EdgeAccountStore(storage);
    super(storage, edgeConfig, accounts, authorityMutation);
    this.edgeAccounts = accounts;
  }

  migrateSingleUserIdentity(input: SingleUserIdentityMigrationInput): Promise<SingleUserIdentityMigrationResult> {
    return this.runOwnerAuthorityMutation(() => this.edgeAccounts.migrateSingleUserIdentity(input,
      async (tx: AccountStorage, result) => {
        // Both account identity and the OAuth pin/epoch commit or roll back
        // together. This transaction-local instance cannot reenter the lane.
        const account = new EdgeAccountStore(tx, true);
        const owner = new SharedEdgeOwnerOAuth(tx, this.edgeConfig, account);
        await owner.activateSingleUser(result.user.id);
      }));
  }
}
