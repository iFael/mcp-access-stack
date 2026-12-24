# Edge break-glass workflow

Use **Edge - Emergency Access Provisioning** from Actions on `main` only. Enter the exact current audited `main` SHA; do not rerun a failed or uncertain attempt. GitHub access and the existing `public-release` environment still apply. The confirmation phrases acknowledge side effects; they are not credentials nor independent approval.

| Mode | Confirmation | Effect |
| --- | --- | --- |
| `verify` (default) | Empty | GET on the canonical public Worker `/health`; no secret, deployment environment, or owner authentication. `EDGE_BREAKGLASS_HEALTH_OK_OWNER_AUTH_NOT_VERIFIED` means only public health was verified. |
| `sync-owner-secret` | `SYNC_EDGE_OWNER_SECRET` | In an authorized incident, syncs the existing owner secret to the Edge Worker and verifies that the owner route authenticates without accepting a mutation request. Wrangler may create and activate a new Worker version. |
| `migrate-single-user` | `MIGRATE_OWNER_TO_RAFAEL` | In an authorized incident, preserves the previous sync and owner-authentication steps, then requests the existing historical identity migration after rechecking main. |

Do not use the two incident modes as a health check. The older default could sync the owner secret; use the explicit repair mode only when that effect is intended. If a write may have reached Cloudflare, inspect the Worker deployment and health before deciding any further recovery. The incident job shares the GitHub Edge workflow lock and does not cancel a running job. A newly queued job can replace a pending one, so do not queue an incident while another Edge operation is pending. This is not a lock against direct Cloudflare or other external writers: check that the exact Worker exists, the active deployment is at 100%, the latest version matches it and no competing writer is open. Wrangler can attempt to create a draft Worker if its target is not found; do not treat the GitHub main SHA as a Cloudflare state check. This change does not move, rotate or narrow either Cloudflare credential.

The routine release path stays automated. Keeping emergency credentials outside CI under the owner's control is the intended cutover; this draft has not moved them or verified an out-of-CI restore. Do not remove the current CI credential until a qualifying real release, the remaining consumer audit and the owner's emergency access have all been verified.
