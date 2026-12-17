// LINE event hooks called by the platform webhooks in index.js.
// OWNED BY the lazy-pos-crm desk (customer CRM + booking). The webhook routes,
// signature checks and staff attendance stay in index.js (lazy-pos-line desk).

// Customer events on a shop's own OA (1:1 chat, postbacks), signature verified.
// ctx = { storeId, q, audit, client /* LINE client with the shop token | null */, reply(msg),
//         staffPush(storeId, locationId, messages, retryKeyName) /* post to the staff group via owo, counts quota */ }
export async function onCustomerEvent(ctx, ev) {}

// owo staff bot events in a bound staff group that attendance did not consume
// (postbacks, other text). Return true when handled.
// ctx = { storeId, locationId /* null = store-wide group */, groupId, staffUser /* {id,name}|null */, q, audit, reply(msg), staffPush }
// NOTE: in a group, LINE includes source.userId only for message events — a
// postback cannot tell which staff pressed it.
export async function onStaffGroupEvent(ctx, ev) { return false; }
