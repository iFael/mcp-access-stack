"""Report-only preflight for the future VM1 coordinator binding.

It classifies normalized observations, not trusted attestations. It does not
connect to the machine, start units, configure permissions, or authorize releases.
Even a complete snapshot only goes to human review.
"""
IDENTITIES=("producer_uid","controller_uid","authority_uid","controller_gid")
DENIALS=(
    "producer_elevation_denied","producer_socket_denied","wrong_peer_uid_denied",
    "producer_policy_read_denied","producer_policy_write_denied","controller_policy_read_denied","controller_policy_write_denied",
    "producer_state_read_denied","producer_state_write_denied","controller_state_read_denied","controller_state_write_denied",
    "release_service_authority_access_denied","preparer_manager_access_denied",
)
CHANNEL=("private_socket_proven","durable_receipt_proven","recovery_proven")
LEGACY=("scheduling_closed","active_count","unsettled_count","root_bypass_denied")


def exact(value, names):
    return type(value) is dict and set(value)==set(names)


def principal(value):
    return type(value) is int and 0<value<2**32-1


def report(evidence):
    out={"decision":"blocked","blockers":[],"activation_enabled":False}
    failures=out["blockers"]
    if not exact(evidence,("target","observer","legacy","roles","denials","channel")) or (
        evidence["target"]!="mcp-access-stack" or evidence["observer"]!="read_only"
    ):
        failures.append("evidence_incomplete")
        return out
    legacy,roles,denials,channel=(evidence[k] for k in ("legacy","roles","denials","channel"))
    if not (exact(legacy,LEGACY) and exact(roles,(*IDENTITIES,"producer_gids")) and
            exact(denials,DENIALS) and exact(channel,CHANNEL)):
        failures.append("evidence_incomplete")
        return out
    if legacy["scheduling_closed"] is not True:
        failures.append("legacy_scheduling_not_closed")
    if any(type(legacy[k]) is not int or legacy[k]!=0 for k in ("active_count","unsettled_count")):
        failures.append("legacy_actions_not_quiescent")
    if legacy["root_bypass_denied"] is not True:
        failures.append("legacy_root_path_uncontained")
    if not all(principal(roles[k]) for k in IDENTITIES) or (
        len({roles[k] for k in IDENTITIES[:3]})!=3
    ):
        failures.append("roles_not_separate")
    groups=roles["producer_gids"]
    if type(groups) is not list or not groups or any(not principal(x) for x in groups):
        failures.append("producer_groups_unproven")
    elif roles["controller_gid"] in groups:
        failures.append("producer_in_controller_group")
    for positive in (denials,channel):
        failures.extend(f"{key}_unproven" for key,value in positive.items() if value is not True)
    if not failures:
        out["decision"]="review_required"
    return out
