/* =====================================================================
   The Reflect Co — Shopify Sync Edge Function
   Secure server-side proxy between the CRM and the Shopify Admin API.
   The Shopify credentials never reach the browser. Admin-only.

   Auth model (as of 2026 Dev Dashboard apps):
     Client Credentials Grant (CCG) — SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET
     are exchanged for a 24-hour access token at
     https://{shop}/admin/oauth/access_token. The token is cached in the
     shopify_tokens table until 60s before expiry and re-fetched on demand.
     Backward-compat: if SHOPIFY_ADMIN_TOKEN is set (legacy static token),
     it's used directly and CCG is skipped.

   POST body: { action: string, payload?: object }
   Actions:
     - test_connection      verify credentials + store reachability
     - pull_products        fetch products + inventory -> upsert into products
     - push_account         create a Shopify customer from a CRM account
     - create_draft_order   create a Shopify draft order from a CRM order
     - get_order_status     fetch fulfillment status + tracking for an order
     - register_webhooks    register all four topics via GraphQL (idempotent)
   ===================================================================== */

// deno-lint-ignore-file no-explicit-any
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

/* CCG credentials (preferred, Dev Dashboard 2026+) */
const SHOPIFY_CLIENT_ID     = Deno.env.get("SHOPIFY_CLIENT_ID") ?? "";
const SHOPIFY_CLIENT_SECRET = Deno.env.get("SHOPIFY_CLIENT_SECRET") ?? "";
const SHOPIFY_SHOP          = Deno.env.get("SHOPIFY_SHOP") ?? Deno.env.get("SHOPIFY_STORE_URL") ?? "";

/* Legacy static token (backward compat) */
const LEGACY_TOKEN          = Deno.env.get("SHOPIFY_ADMIN_TOKEN") ?? "";

const API_VERSION           = Deno.env.get("SHOPIFY_API_VERSION") ?? "2026-07";
const SUPABASE_URL          = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON         = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SERVICE_KEY           = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

/* CORS allow-list */
const DEFAULT_ORIGINS = [
  "https://dnarsete.github.io",
  "http://localhost:5173",
  "http://localhost:3000",
];
const ALLOWED_ORIGINS = new Set(
  (Deno.env.get("ALLOWED_ORIGINS") ?? "").split(",").map(s => s.trim()).filter(Boolean).concat(DEFAULT_ORIGINS)
);

function corsHeaders(req: Request): HeadersInit {
  const origin = req.headers.get("Origin") || "";
  const allowed = ALLOWED_ORIGINS.has(origin) ? origin : "null";
  return {
    "Access-Control-Allow-Origin": allowed,
    "Vary": "Origin",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Content-Type": "application/json",
  };
}

serve(async (req: Request): Promise<Response> => {
  const cors = corsHeaders(req);
  const json = (obj: any, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: cors });

  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  if (!SHOPIFY_SHOP) {
    return json({ error: "Shopify not configured. Set SHOPIFY_SHOP (e.g. the-reflect-co.myshopify.com) as a Supabase secret." }, 500);
  }
  const usingCCG = !!(SHOPIFY_CLIENT_ID && SHOPIFY_CLIENT_SECRET);
  if (!usingCCG && !LEGACY_TOKEN) {
    return json({ error: "Shopify not configured. Set SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET (Dev Dashboard app) or the legacy SHOPIFY_ADMIN_TOKEN." }, 500);
  }

  /* --- verify caller is authenticated + not disabled ---
     Two authorization tiers:
       Rep-safe actions (create_draft_order, push_account, get_order_status)
         — either role works. RLS filters what data they can read via the
         userClient; a rep can only touch their own rows.
       Admin-only actions (test_connection, pull_products, register_webhooks)
         — admin role required. These read/write shared state (settings,
         product catalog, webhook subscriptions) that reps shouldn't touch. */
  const authHeader = req.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) return json({ error: "Authorization required" }, 401);
  const userClient = createClient(SUPABASE_URL, SUPABASE_ANON, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  const { data: userData, error: userErr } = await userClient.auth.getUser();
  if (userErr || !userData?.user) return json({ error: "Not authenticated" }, 401);
  const { data: profile } = await userClient
    .from("profiles").select("role, rep_id, disabled").eq("id", userData.user.id).single();
  if (!profile || profile.disabled) {
    return json({ error: "Access denied. Contact your administrator." }, 403);
  }

  /* service-role client — bypasses RLS for sync writes and token cache */
  const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }
  const action = body?.action;
  const payload = body?.payload || {};

  /* Per-action authorization */
  const ADMIN_ONLY = new Set(["test_connection", "pull_products", "register_webhooks"]);
  if (ADMIN_ONLY.has(action) && profile.role !== "admin") {
    return json({ error: "Admin access required for this action." }, 403);
  }

  /* For rep-scoped actions, verify the payload references records the rep owns.
     Prevents a rep from crafting a request to push another rep's order. */
  if (profile.role !== "admin") {
    if (action === "create_draft_order" || action === "get_order_status") {
      const orderId = payload?.order_id;
      if (orderId) {
        const { data: ord } = await userClient.from("orders").select("id, rep_id").eq("id", orderId).maybeSingle();
        if (!ord) return json({ error: "Order not found or not accessible to you." }, 403);
        if (profile.rep_id && ord.rep_id !== profile.rep_id) {
          return json({ error: "You can only push your own orders to Shopify." }, 403);
        }
      }
    }
    if (action === "push_account" || action === "update_account") {
      const accountId = payload?.account_id;
      if (accountId) {
        const { data: acc } = await userClient.from("accounts").select("id, rep_id").eq("id", accountId).maybeSingle();
        if (!acc) return json({ error: "Account not found or not accessible to you." }, 403);
        if (profile.rep_id && acc.rep_id !== profile.rep_id) {
          return json({ error: "You can only sync your own accounts to Shopify." }, 403);
        }
      }
    }
  }

  try {
    let result: any;
    switch (action) {
      case "test_connection":    result = await testConnection(db); break;
      case "pull_products":      result = await pullProducts(db); break;
      case "push_account":       result = await pushAccount(db, payload); break;
      case "update_account":     result = await updateAccount(db, payload); break;
      case "create_draft_order": result = await createDraftOrder(db, payload); break;
      case "get_order_status":   result = await getOrderStatus(db, payload); break;
      case "sync_pending_payments": result = await syncPendingPayments(db, payload); break;
      case "register_webhooks":  result = await registerWebhooks(db); break;
      default: return json({ error: `Unknown action: ${action}` }, 400);
    }
    await logSync(db, action, "success", result, userData.user.id);
    return json({ ok: true, ...result });
  } catch (e: any) {
    const msg = e?.message || String(e);
    await logSync(db, action || "unknown", "error", { message: msg }, userData.user.id);
    return json({ error: msg }, 502);
  }
});

/* ------------------------- Auth: CCG token acquisition ------------------------- */

function storeHost() {
  return SHOPIFY_SHOP.replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

/* Fetches a CCG access token, cached in shopify_tokens until 60s before expiry.
   Reference: https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens/client-credentials-grant */
async function getCCGToken(db: any): Promise<string> {
  const cacheKey = "access_token";
  /* 1. Try cache */
  const { data: cached } = await db.from("shopify_tokens").select("*").eq("key", cacheKey).maybeSingle();
  if (cached && new Date(cached.expires_at).getTime() > Date.now() + 60_000) {
    return cached.access_token;
  }
  /* 2. Exchange credentials for a fresh token */
  const params = new URLSearchParams();
  params.set("client_id", SHOPIFY_CLIENT_ID);
  params.set("client_secret", SHOPIFY_CLIENT_SECRET);
  params.set("grant_type", "client_credentials");

  const res = await fetch(`https://${storeHost()}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`CCG token exchange failed (${res.status}): ${text.slice(0, 400)}`);
  }
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { throw new Error(`CCG token response not JSON: ${text.slice(0, 200)}`); }
  const token = parsed?.access_token;
  if (!token) throw new Error(`CCG response missing access_token: ${text.slice(0, 200)}`);
  const expiresIn = Number(parsed?.expires_in || 86399);
  const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

  /* 3. Persist to cache */
  await db.from("shopify_tokens").upsert({
    key: cacheKey,
    access_token: token,
    scope: parsed?.scope || null,
    expires_at: expiresAt,
    updated_at: new Date().toISOString(),
  }, { onConflict: "key" });

  return token;
}

/* Returns the active token — either the legacy static one, or a fresh CCG one. */
async function getShopifyToken(db: any): Promise<string> {
  if (LEGACY_TOKEN) return LEGACY_TOKEN;
  return await getCCGToken(db);
}

/* ------------------------- HTTP helpers ------------------------- */

function shopifyUrl(path: string) {
  return `https://${storeHost()}/admin/api/${API_VERSION}/${path}`;
}

async function shopifyFetch(db: any, path: string, opts: RequestInit = {}): Promise<{ body: any; headers: Headers }> {
  const token = await getShopifyToken(db);
  const res = await fetch(shopifyUrl(path), {
    ...opts,
    headers: {
      "X-Shopify-Access-Token": token,
      "Content-Type": "application/json",
      "Accept": "application/json",
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  let parsed: any;
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = text; }
  if (!res.ok) {
    const detail = typeof parsed === "string" ? parsed : JSON.stringify(parsed);
    throw new Error(`Shopify API ${res.status}: ${detail.slice(0, 400)}`);
  }
  return { body: parsed, headers: res.headers };
}

async function shopifyGraphQL(db: any, query: string, variables?: any): Promise<any> {
  const token = await getShopifyToken(db);
  const res = await fetch(`https://${storeHost()}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: {
      "X-Shopify-Access-Token": token,
      "Content-Type": "application/json",
      "Accept": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { throw new Error(`Shopify GraphQL response not JSON: ${text.slice(0, 400)}`); }
  if (!res.ok) throw new Error(`Shopify GraphQL ${res.status}: ${text.slice(0, 400)}`);
  if (parsed.errors) throw new Error(`Shopify GraphQL errors: ${JSON.stringify(parsed.errors).slice(0, 400)}`);
  return parsed.data;
}

function nextPageInfo(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  const m = linkHeader.split(",").find((p) => p.includes('rel="next"'));
  if (!m) return null;
  const url = m.match(/<([^>]+)>/)?.[1];
  if (!url) return null;
  return new URL(url).searchParams.get("page_info");
}

async function logSync(db: any, action: string, status: string, detail: any, userId: string) {
  try {
    await db.from("shopify_sync_log").insert({ action, status, detail, user_id: userId });
  } catch (_) { /* logging must never break the response */ }
}

/* ------------------------- actions ------------------------- */

async function testConnection(db: any) {
  const { body } = await shopifyFetch(db, "shop.json");
  return {
    shop: {
      name: body?.shop?.name,
      domain: body?.shop?.myshopify_domain,
      email: body?.shop?.email,
      currency: body?.shop?.currency,
      plan: body?.shop?.plan_name,
    },
    api_version: API_VERSION,
    auth_mode: LEGACY_TOKEN ? "legacy_token" : "ccg",
  };
}

async function pullProducts(db: any) {
  const products: any[] = [];
  let pageInfo: string | null = null;
  let pages = 0;
  /* Raised cap: 100 pages × 250 = 25,000 variants. Also expose hit_cap so
     admins know when Shopify has more products than we pulled. */
  const MAX_PAGES = 100;
  do {
    pages++;
    const path = pageInfo
      ? `products.json?limit=250&page_info=${encodeURIComponent(pageInfo)}`
      : `products.json?limit=250`;
    const { body, headers } = await shopifyFetch(db, path);
    products.push(...(body?.products || []));
    pageInfo = nextPageInfo(headers.get("Link"));
  } while (pageInfo && pages < MAX_PAGES);
  const hit_cap = !!(pageInfo && pages >= MAX_PAGES);

  const variants: any[] = [];
  for (const p of products) {
    for (const v of (p.variants || [])) {
      variants.push({
        shopify_product_id: String(p.id),
        shopify_variant_id: String(v.id),
        shopify_inventory_item_id: v.inventory_item_id ? String(v.inventory_item_id) : null,
        sku: (v.sku || "").trim(),
        name: p.title + (v.title && v.title !== "Default Title" ? ` — ${v.title}` : ""),
        price: Number(v.price || 0),
        active: p.status === "active",
      });
    }
  }

  const invByItem: Record<string, number> = {};
  const itemIds = variants.map((v) => v.shopify_inventory_item_id).filter(Boolean) as string[];
  for (let i = 0; i < itemIds.length; i += 50) {
    const batch = itemIds.slice(i, i + 50).join(",");
    const { body } = await shopifyFetch(db, `inventory_levels.json?inventory_item_ids=${batch}&limit=250`);
    for (const lvl of (body?.inventory_levels || [])) {
      const id = String(lvl.inventory_item_id);
      invByItem[id] = (invByItem[id] || 0) + Number(lvl.available || 0);
    }
  }

  /* Detect SKU collisions BEFORE the upsert so we don't silently overwrite one
     variant with another. Log the collision to shopify_sync_log so an admin
     can rename the SKUs in Shopify. */
  const seenSku = new Map<string, any>();
  const collisions: any[] = [];
  for (const v of variants) {
    if (!v.sku) continue;
    if (seenSku.has(v.sku)) {
      collisions.push({ sku: v.sku, first: seenSku.get(v.sku).shopify_variant_id, dupe: v.shopify_variant_id });
    } else {
      seenSku.set(v.sku, v);
    }
  }
  if (collisions.length) {
    try {
      await db.from("shopify_sync_log").insert({
        action: "pull_products:sku_collisions",
        status: "error",
        detail: { collisions },
      });
    } catch (_) { /* logging must never break */ }
  }

  let upserted = 0, skippedNoSku = 0;
  const upsertErrors: { sku: string; message: string }[] = [];
  const pulledSkus: string[] = [];
  const priceChanges: { sku: string; from: number; to: number }[] = [];
  const skippedNoSkuNames: string[] = [];
  /* SKU changes made in Shopify and carried into the CRM by this sync. */
  const skuRenamed: { from: string; to: string; name: string }[] = [];
  const skuReplaced: { from: string; to: string; name: string; reason: string }[] = [];
  const nowIso = new Date().toISOString();

  /* Match each Shopify variant to an EXISTING CRM row before upserting:
     first by the Shopify variant id the row is already linked to, then by
     SKU (ignoring case and surrounding spaces), else it is a new row.

     Shopify is the source of truth for the SKU. When a linked variant's SKU
     was changed in Shopify, the CRM row's SKU is changed to match, so the
     product keeps one row and one history. (The CRM used to keep its old
     SKU forever, and its own edit screen cannot change a SKU.) */
  const normSku = (s: string) => String(s || "").trim().toUpperCase();
  const existingBySku = new Map<string, any>();      /* exact SKU text -> row */
  const existingByNorm = new Map<string, any>();     /* normalized SKU -> row */
  const existingByVariant = new Map<string, any>();
  const allExisting: any[] = [];
  try {
    const { data: existingRows } = await db.from("products")
      .select("sku, price, shopify_variant_id").limit(10000);
    for (const r of (existingRows || [])) {
      allExisting.push(r);
      existingBySku.set(r.sku, r);
      existingByNorm.set(normSku(r.sku), r);
      if (r.shopify_variant_id) existingByVariant.set(String(r.shopify_variant_id), r);
    }
  } catch (_) { /* non-fatal: fall back to exact-SKU upserts */ }
  const matchedExisting = new Set<any>();

  /* Take a CRM row out of service without deleting it: past orders still
     reference its SKU. Unlinking it stops later syncs matching it again. */
  const retireRow = async (row: any) => {
    await db.from("products")
      .update({ active: false, shopify_variant_id: null, synced_at: nowIso })
      .eq("sku", row.sku);
    if (row.shopify_variant_id) existingByVariant.delete(String(row.shopify_variant_id));
    row.shopify_variant_id = null;
  };

  /* Change a CRM row's SKU to the text Shopify now has. Returns "" on
     success, otherwise the reason it could not be changed. */
  const renameRow = async (row: any, newSku: string) => {
    const oldSku = row.sku;
    const ren = await db.from("products").update({ sku: newSku }).eq("sku", oldSku).select("sku");
    if (ren.error || !ren.data || !ren.data.length) return ren.error ? String(ren.error.message || ren.error) : "no row was updated";
    existingBySku.delete(oldSku);
    existingByNorm.delete(normSku(oldSku));
    row.sku = newSku;
    existingBySku.set(newSku, row);
    existingByNorm.set(normSku(newSku), row);
    return "";
  };

  for (const v of variants) {
    if (!v.sku) { skippedNoSku++; skippedNoSkuNames.push(v.name); continue; }
    const stock = v.shopify_inventory_item_id ? (invByItem[v.shopify_inventory_item_id] ?? 0) : 0;
    const linked = existingByVariant.get(v.shopify_variant_id) || null;
    const holder = existingBySku.get(v.sku) || null;          /* row that already has this exact SKU */
    let existing = linked || holder || existingByNorm.get(normSku(v.sku)) || null;
    let targetSku = v.sku;

    if (existing && existing.sku !== v.sku) {
      /* The CRM row's SKU is not what Shopify has now. */
      const oldSku = existing.sku;
      if (holder && holder !== existing) {
        /* Another CRM row already uses the new SKU: it takes over, and the
           old row is retired. */
        await retireRow(existing);
        skuReplaced.push({ from: oldSku, to: v.sku, name: v.name, reason: "the new SKU already existed in the CRM" });
        matchedExisting.add(existing);
        existing = holder;
      } else {
        const why = await renameRow(existing, v.sku);
        if (!why) {
          skuRenamed.push({ from: oldSku, to: v.sku, name: v.name });
        } else if (normSku(oldSku) === normSku(v.sku)) {
          /* Only case or spacing differs and the rename was refused: keep
             writing to the existing row rather than create a near-duplicate. */
          targetSku = oldSku;
        } else {
          /* The rename was refused (for example the old SKU is referenced
             elsewhere): retire the old row and create one under the new SKU. */
          await retireRow(existing);
          skuReplaced.push({ from: oldSku, to: v.sku, name: v.name, reason: why });
          matchedExisting.add(existing);
          existing = null;
        }
      }
    }
    if (existing) matchedExisting.add(existing);
    if (existing) {
      /* Keep the in-memory link current so a later variant in this same
         pull (e.g. two products that swapped SKUs) matches the right row. */
      if (existing.shopify_variant_id && String(existing.shopify_variant_id) !== v.shopify_variant_id) {
        existingByVariant.delete(String(existing.shopify_variant_id));
      }
      existing.shopify_variant_id = v.shopify_variant_id;
      existingByVariant.set(v.shopify_variant_id, existing);
    }

    const { error } = await db.from("products").upsert({
      sku: targetSku,
      name: v.name,
      price: v.price,
      stock,
      active: v.active,
      shopify_product_id: v.shopify_product_id,
      shopify_variant_id: v.shopify_variant_id,
      shopify_inventory_item_id: v.shopify_inventory_item_id,
      synced_at: nowIso,
    }, { onConflict: "sku" });
    if (!error) {
      upserted++; pulledSkus.push(targetSku);
      if (existing && Number(existing.price) !== v.price) {
        priceChanges.push({ sku: targetSku, from: Number(existing.price), to: v.price });
      }
    } else upsertErrors.push({ sku: targetSku, message: String(error.message || error) });
  }

  /* CRM products no Shopify variant matched. These are never updated by a
     sync, so their price stays whatever was typed into the CRM. */
  const unmatchedCrm: string[] = [];
  for (const r of allExisting) {
    if (!matchedExisting.has(r)) unmatchedCrm.push(r.sku);
  }
  /* A failed upsert used to be dropped silently, leaving the CRM price/stock
     stale while the sync still reported success. Log it so it is visible. */
  if (upsertErrors.length) {
    try {
      await db.from("shopify_sync_log").insert({
        action: "pull_products:upsert_errors",
        status: "error",
        detail: { count: upsertErrors.length, errors: upsertErrors.slice(0, 20) },
      });
    } catch (_) { /* logging must never break */ }
  }
  /* Keep a record of every SKU this sync changed to match Shopify. */
  if (skuRenamed.length || skuReplaced.length) {
    try {
      await db.from("shopify_sync_log").insert({
        action: "pull_products:sku_changes",
        status: "success",
        detail: { renamed: skuRenamed.slice(0, 50), replaced: skuReplaced.slice(0, 50) },
      });
    } catch (_) { /* logging must never break */ }
  }

  /* Detect products that were deleted in Shopify: any DB row with a
     shopify_variant_id that we DIDN'T see this pull. Soft-delete them
     by setting active=false so reps stop being offered them, but keep
     the row for order-history reference.
     IMPORTANT: if hit_cap is true, pulledSkus is only a partial list of
     what's really in Shopify. Deactivating "stale" based on a partial
     list would mark every linked product beyond the page cap as
     inactive — silent data loss. Skip the deactivation sweep entirely
     when we didn't see the whole catalog. */
  let deactivated = 0;
  if (!hit_cap) {
    try {
      const linked = await db.from("products").select("sku")
        .not("shopify_variant_id", "is", null).eq("active", true);
      const stalePulled = new Set(pulledSkus);
      const stale = (linked.data || []).filter((r: any) => !stalePulled.has(r.sku));
      if (stale.length) {
        const staleSkus = stale.map((r: any) => r.sku);
        await db.from("products").update({ active: false, synced_at: nowIso }).in("sku", staleSkus);
        deactivated = stale.length;
      }
    } catch (_) { /* non-fatal */ }
  }

  await db.from("settings").upsert({ key: "shopify_connected", value: true });
  await db.from("settings").upsert({ key: "shopify_store_url", value: storeHost() });
  await db.from("settings").upsert({ key: "shopify_last_product_sync", value: nowIso });
  await db.from("settings").upsert({ key: "shopify_product_count", value: upserted });

  return {
    products_found: products.length,
    variants_found: variants.length,
    upserted,
    failed: upsertErrors.length,
    failed_samples: upsertErrors.slice(0, 5),
    price_changes: priceChanges.slice(0, 50),
    sku_renamed: skuRenamed.slice(0, 50),
    sku_replaced: skuReplaced.slice(0, 50),
    unmatched_crm_skus: unmatchedCrm.slice(0, 50),
    deactivated,
    skipped_no_sku: skippedNoSku,
    skipped_no_sku_names: skippedNoSkuNames.slice(0, 20),
    sku_collisions: collisions.length,
    hit_cap,
    synced_at: nowIso,
  };
}

async function pushAccount(db: any, payload: any) {
  const accountId = payload?.account_id;
  if (!accountId) throw new Error("payload.account_id required");
  const { data: acc, error } = await db.from("accounts").select("*").eq("id", accountId).single();
  if (error || !acc) throw new Error("Account not found");
  if (acc.shopify_customer_id) {
    return { already_linked: true, shopify_customer_id: acc.shopify_customer_id };
  }
  /* Dedupe: if a Shopify customer already exists with this email (e.g. the
     account was deleted and re-created, or a Shopify customer existed
     before the CRM), link to it instead of creating a duplicate.
     Switched from REST customers/search.json (deprecated / scheduled
     for removal — silently started returning empty results) to the
     GraphQL customers(query:) endpoint which is the current supported
     path. Logs the failure instead of swallowing it so a future break
     is visible in sync_log. */
  if (acc.email) {
    try {
      const dedup = await shopifyGraphQL(db, `
        query($q: String!) {
          customers(first: 1, query: $q) { edges { node { id email } } }
        }
      `, { q: `email:${acc.email}` });
      const edge = dedup?.data?.customers?.edges?.[0];
      const gid  = edge?.node?.id || "";
      /* GID format: "gid://shopify/Customer/1234567890". Strip prefix. */
      const numericId = gid.split("/").pop();
      if (numericId) {
        await db.from("accounts").update({ shopify_customer_id: numericId }).eq("id", accountId);
        return { deduped: true, shopify_customer_id: numericId };
      }
    } catch (e: any) {
      console.warn("[pushAccount] GraphQL dedup lookup failed:", e?.message || e);
      /* fall through and create fresh — safer to make a possible dup than block the push */
    }
  }
  const nameParts = (acc.billing_name || acc.business_name || "").trim().split(/\s+/);
  /* Build a STRUCTURED address so Shopify can use it for checkout,
     tax calc, and shipping-zone matching. A single-line string used to
     go here — Shopify accepted it but the checkout couldn't use it. */
  const bizStreet = acc.business_street || acc.business_address || null;
  const addressBlock = (bizStreet && acc.business_city && acc.business_state && acc.business_zip) ? [{
    address1: bizStreet,
    address2: acc.business_suite || undefined,
    city: acc.business_city,
    province: acc.business_state,
    zip: acc.business_zip,
    country: "United States",
    country_code: "US",
    country_name: "United States",
    first_name: nameParts[0] || acc.business_name || "Account",
    last_name: nameParts.slice(1).join(" ") || "",
    company: acc.business_name || undefined,
    phone: acc.business_phone || acc.cell || undefined,
    default: true,
  }] : undefined;
  const customer: any = {
    first_name: nameParts[0] || acc.business_name || "Account",
    last_name: nameParts.slice(1).join(" ") || "",
    email: acc.email || undefined,
    phone: acc.business_phone || acc.cell || undefined,
    note: `CRM account ${acc.account_number} · type ${acc.type || "—"} · rep ${acc.rep_id || "—"}`,
    tags: ["reflect-crm", acc.type || ""].filter(Boolean).join(", "),
    addresses: addressBlock,
  };
  const { body } = await shopifyFetch(db, "customers.json", {
    method: "POST",
    body: JSON.stringify({ customer }),
  });
  const shopifyId = body?.customer?.id ? String(body.customer.id) : null;
  if (shopifyId) {
    await db.from("accounts").update({ shopify_customer_id: shopifyId }).eq("id", accountId);
  }
  return { created: true, shopify_customer_id: shopifyId };
}

async function updateAccount(db: any, payload: any) {
  const accountId = payload?.account_id;
  if (!accountId) throw new Error("payload.account_id required");
  const { data: acc, error } = await db.from("accounts").select("*").eq("id", accountId).single();
  if (error || !acc) throw new Error("Account not found");
  if (!acc.shopify_customer_id) {
    /* No Shopify link yet — fall through to push_account to create it. */
    return await pushAccount(db, payload);
  }

  const nameParts = (acc.billing_name || acc.business_name || "").trim().split(/\s+/);
  const bizStreet = acc.business_street || acc.business_address || null;
  const structuredAddress = (bizStreet && acc.business_city && acc.business_state && acc.business_zip) ? {
    address1: bizStreet,
    address2: acc.business_suite || undefined,
    city: acc.business_city,
    province: acc.business_state,
    zip: acc.business_zip,
    country: "United States",
    country_code: "US",
    country_name: "United States",
    first_name: nameParts[0] || acc.business_name || "Account",
    last_name: nameParts.slice(1).join(" ") || "",
    company: acc.business_name || undefined,
    phone: acc.business_phone || acc.cell || undefined,
    default: true,
  } : null;

  const customer: any = {
    id: Number(acc.shopify_customer_id),
    first_name: nameParts[0] || acc.business_name || "Account",
    last_name: nameParts.slice(1).join(" ") || "",
    email: acc.email || undefined,
    phone: acc.business_phone || acc.cell || undefined,
    note: `CRM account ${acc.account_number} · type ${acc.type || "—"} · rep ${acc.rep_id || "—"}`,
    tags: ["reflect-crm", acc.type || ""].filter(Boolean).join(", "),
  };

  const { body } = await shopifyFetch(db, `customers/${acc.shopify_customer_id}.json`, {
    method: "PUT",
    body: JSON.stringify({ customer }),
  });

  /* PUT customer doesn't accept address changes — those go through a separate
     endpoint. Update the default address explicitly if we have one. */
  if (structuredAddress && body?.customer?.default_address?.id) {
    try {
      await shopifyFetch(db, `customers/${acc.shopify_customer_id}/addresses/${body.customer.default_address.id}.json`, {
        method: "PUT",
        body: JSON.stringify({ address: structuredAddress }),
      });
    } catch (e: any) {
      console.error("[shopify-sync] Address update failed:", e?.message || String(e));
    }
  } else if (structuredAddress) {
    /* No default address yet — create one. */
    try {
      await shopifyFetch(db, `customers/${acc.shopify_customer_id}/addresses.json`, {
        method: "POST",
        body: JSON.stringify({ address: { ...structuredAddress, default: true } }),
      });
    } catch (e: any) {
      console.error("[shopify-sync] Address create failed:", e?.message || String(e));
    }
  }

  return { updated: true, shopify_customer_id: acc.shopify_customer_id };
}

/* Look up the rep-on-file email for an order so we can BCC them on the
   invoice. Returns null if the order has no rep_id, if no profile matches,
   or if the profile has no email. Uses maybeSingle() so a missing match is
   just null rather than an error. */
async function getRepEmailForOrder(db: any, ord: any): Promise<string | null> {
  const repId = ord?.rep_id;
  if (!repId) return null;
  try {
    const { data } = await db.from("profiles").select("email").eq("rep_id", repId).maybeSingle();
    return data?.email || null;
  } catch (_) { return null; }
}

/* Duplicate-safe finalize helper: look up an EXISTING Shopify draft whose
   note contains this CRM order's order_number. Used when the CRM has no
   shopify_draft_order_id stored but a previous attempt may have actually
   reached Shopify (e.g., first push created the draft, then the client
   never received the response because the tab closed or the network
   dropped). Adopting an orphan draft here prevents the retry from
   creating a second draft in Shopify for the same CRM order.

   Search strategy:
     · Shopify Draft Orders API supports `note`-based lookup only via
       full-list scan; there is no server-side substring filter. We tag
       every reflect-created draft with "reflect-crm" so we can narrow
       the list by tag first.
     · With tag=reflect-crm, we page 250 at a time and scan the notes
       client-side for the exact substring "· ORD-NNNN". Most stores
       will have far fewer than 250 open reflect drafts at any moment
       (drafts get completed on invoice payment and drop off), so this
       is O(1) in practice.
     · Returns the draft object if found, null otherwise. Caller decides
       whether to adopt it. */
async function findExistingDraftByOrderNumber(db: any, orderNumber: string): Promise<any | null> {
  if (!orderNumber) return null;
  try {
    const path = `draft_orders.json?limit=250&status=open`;
    const res = await shopifyFetch(db, path, { method: "GET" });
    const drafts = res.body?.draft_orders || [];
    /* Match on the exact " · ORD-NNNN" boundary so ORD-102 doesn't
       collide with ORD-1024. */
    const needle = ` · ${orderNumber}`;
    for (const d of drafts) {
      const note: string = String(d?.note || "");
      const tags: string = String(d?.tags || "");
      if (tags.includes("reflect-crm") && note.includes(needle)) {
        return d;
      }
    }
    return null;
  } catch (e: any) {
    console.warn("[shopify-sync] findExistingDraftByOrderNumber failed:", e?.message || e);
    return null;
  }
}

async function createDraftOrder(db: any, payload: any) {
  const orderId = payload?.order_id;
  const forceResend = payload?.force_resend === true;
  /* Hoisted so the 404 fall-through, orphan-adopt and create-new-draft
     paths can all deliver the invoice to the rep's chosen recipient.
     Previously the override was captured inside the forceResend branch
     and silently discarded whenever a resend landed in a different code
     path (e.g. stored draft 404s → create fresh draft → invoice goes to
     the account email, not the override). */
  const overrideTo = typeof payload?.override_to === "string" ? payload.override_to.trim() : "";
  if (overrideTo && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(overrideTo)) {
    return {
      invoice_sent: false,
      invoice_send_error: "Override email is not a valid address: " + overrideTo,
      resent: forceResend,
    };
  }
  if (!orderId) throw new Error("payload.order_id required");
  const { data: ord, error } = await db
    .from("orders").select("*, account:accounts(*)").eq("id", orderId).single();
  if (error || !ord) throw new Error("Order not found");

  /* Retry-queue bookkeeping — bump attempts up front so we don't lose
     the counter if the function crashes mid-run. `push_state` was set
     to 'in_progress' by shopify_claim_retry_batch() or by the client
     immediately before this call. Manual "Push now" clicks pre-set it
     too (see app.js orders.pushToShopify).

     SKIP on force_resend. A user-triggered resend is not a retry; counting
     it against the attempt budget would mean 25 resends to a billing
     contact flipped the order to failed_permanent on its next real retry.
     Resends also don't need the 5-min lock since the user initiated them. */
  const currentAttempts: number = Number(ord.shopify_push_attempts || 0) + (forceResend ? 0 : 1);
  if (!forceResend) {
    await db.from("orders").update({
      shopify_push_attempts: currentAttempts,
      shopify_push_last_attempt_at: new Date().toISOString(),
      shopify_push_locked_until: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    }).eq("id", orderId);
  }

  /* Wrap the whole rest of the function so any failure gets the
     pending_retry treatment (next_at scheduled by backoff, error saved
     to shopify_push_last_error) instead of a silent CRM/Shopify
     divergence. */
  const markSucceeded = async () => {
    await db.from("orders").update({
      shopify_push_state: "succeeded",
      shopify_push_next_at: null,
      shopify_push_locked_until: null,
      shopify_push_last_error: null,
    }).eq("id", orderId);
  };
  const markFailed = async (msg: string) => {
    /* Backoff mirrors the SQL helper shopify_retry_delay(attempts).
       Attempt 1→1min, 2→5min, 3→15min, 4-24→1h, 25+→failed_permanent. */
    let nextMs: number | null = null;
    let state = "pending_retry";
    if (currentAttempts <= 1) nextMs = 60 * 1000;
    else if (currentAttempts === 2) nextMs = 5 * 60 * 1000;
    else if (currentAttempts === 3) nextMs = 15 * 60 * 1000;
    else if (currentAttempts <= 24) nextMs = 60 * 60 * 1000;
    else { nextMs = null; state = "failed_permanent"; }
    await db.from("orders").update({
      shopify_push_state: state,
      shopify_push_next_at: nextMs ? new Date(Date.now() + nextMs).toISOString() : null,
      shopify_push_locked_until: null,
      shopify_push_last_error: msg,
    }).eq("id", orderId);
  };
  if (ord.shopify_draft_order_id) {
    /* When the client explicitly asks to re-send an existing draft's invoice
       (customer says they never got it, wrong email at the time, billing
       contact wants a copy, etc.), skip the create-new-draft branch entirely
       and re-fire the send_invoice email against the existing draft. No new
       draft, no duplicate — SAME invoice link, same "Lip TX Invoice"
       subject.

       The client may pass `override_to` to send the SAME invoice to a
       different email than the one on the account. Shopify's send_invoice
       API lets us override the To header per call without touching the
       draft itself. */
    if (forceResend) {
      const draftId = ord.shopify_draft_order_id;
      const sendTo = overrideTo || ord.account?.email || null;
      if (!sendTo) {
        return {
          already_linked: true,
          shopify_draft_order_id: draftId,
          invoice_sent: false,
          invoice_send_error: "No email provided and no email on the account — cannot re-send invoice.",
          resent: true,
        };
      }
      try {
        /* Deliberately NOT setting bcc on resend. Shopify's send_invoice
           API only accepts BCC addresses that belong to a Shopify staff
           user on the store, so BCC-ing a rep's gmail returns 422
           "<email> is not a valid bcc address" and the whole call fails.
           The rep triggered the resend from the CRM and sees the outcome
           on screen — a BCC copy isn't worth killing the delivery. */
        await shopifyFetch(db, `draft_orders/${draftId}/send_invoice.json`, {
          method: "POST",
          body: JSON.stringify({
            draft_order_invoice: {
              to: sendTo,
              subject: "Lip TX Invoice",
            },
          }),
        });
        return {
          already_linked: true,
          shopify_draft_order_id: draftId,
          invoice_sent: true,
          sent_to: sendTo,
          override_used: !!overrideTo,
          resent: true,
        };
      } catch (e: any) {
        /* Self-heal on 404: the stored draft is gone (completed, deleted,
           or Shopify-side corrupted). Clear the stale ID on the CRM order
           and fall through to the normal create-new-draft path below —
           that path creates a fresh draft AND sends the invoice, so the
           rep's re-send request still delivers an invoice in one round. */
        const msg = String(e?.message || e || "");
        const is404 = msg.includes("404") || /not found/i.test(msg);
        if (is404) {
          await db.from("orders").update({
            shopify_draft_order_id: null,
            shopify_invoice_url: null,
            shopify_status: null,
          }).eq("id", orderId);
          console.warn("[shopify-sync] Draft " + draftId + " returned 404 — cleared stale link, creating fresh draft.");
          /* Refresh the in-memory order so ord.shopify_draft_order_id is
             null below, letting the fall-through create-new path run. */
          ord.shopify_draft_order_id = null;
          /* Do NOT return here — flow continues into the create-new-draft
             logic below, which will create a new draft and send invoice. */
        } else {
          return {
            already_linked: true,
            shopify_draft_order_id: draftId,
            invoice_sent: false,
            invoice_send_error: "Re-send failed: " + msg,
            resent: true,
          };
        }
      }
    }
    /* Re-check: the forceResend 404 branch may have cleared this. If it
       did, DON'T short-circuit here — fall through to the create-new logic
       below so we make a fresh draft + send its invoice in one round trip. */
    if (ord.shopify_draft_order_id) {
      await markSucceeded();
      return { already_linked: true, shopify_draft_order_id: ord.shopify_draft_order_id };
    }
  }

  /* ADOPT-ORPHANED-DRAFT — before creating a new draft, check whether a
     previous attempt actually created one in Shopify that we never
     recorded. Prevents the "first push reached Shopify, response never
     reached the CRM" race from producing a duplicate draft. */
  if (!ord.shopify_draft_order_id && ord.order_number) {
    const orphan = await findExistingDraftByOrderNumber(db, ord.order_number);
    if (orphan?.id) {
      const orphanId = String(orphan.id);
      const orphanInvoiceUrl = orphan.invoice_url || null;
      const orphanInvoiceSent = !!orphan.invoice_sent_at;
      console.warn(`[shopify-sync] Adopting orphan draft ${orphanId} for order ${ord.order_number} — a prior attempt reached Shopify but the CRM lost the response.`);
      await db.from("orders").update({
        shopify_draft_order_id: orphanId,
        shopify_status: orphanInvoiceSent ? "invoice_sent" : "draft",
        shopify_invoice_url: orphanInvoiceUrl,
      }).eq("id", orderId);
      /* If Shopify says the invoice was already sent on this orphan
         draft, don't send it again. Otherwise send it now. Honor
         overrideTo so a resend that landed here (via 404 fall-through)
         still reaches the recipient the rep chose. */
      const orphanSendTo = overrideTo || ord.account?.email || null;
      let orphanInvoiceSentNow = false;
      if (!orphanInvoiceSent && orphanSendTo) {
        try {
          /* No BCC — Shopify's send_invoice rejects any BCC address that
             isn't a staff user on the store (422), which killed every
             send_invoice call that tried to BCC a rep's gmail. Reps see
             the outcome in the CRM; a BCC copy is not worth losing the
             customer's invoice over. */
          await shopifyFetch(db, `draft_orders/${orphanId}/send_invoice.json`, {
            method: "POST",
            body: JSON.stringify({
              draft_order_invoice: {
                to: orphanSendTo,
                subject: "Lip TX Invoice",
              },
            }),
          });
          await db.from("orders").update({ shopify_status: "invoice_sent" }).eq("id", orderId);
          orphanInvoiceSentNow = true;
        } catch (e: any) {
          /* Non-fatal — adoption still happened. Report but don't fail. */
          console.warn("[shopify-sync] Orphan adopted, but send_invoice failed:", e?.message || e);
        }
      }
      await markSucceeded();
      return {
        adopted: true,
        shopify_draft_order_id: orphanId,
        invoice_url: orphanInvoiceUrl,
        invoice_sent: orphanInvoiceSent || orphanInvoiceSentNow,
        sent_to: orphanInvoiceSentNow ? orphanSendTo : null,
        override_used: orphanInvoiceSentNow && !!overrideTo && overrideTo !== (ord.account?.email || ""),
        resent: forceResend,
      };
    }
  }

  const skus = (ord.items || []).map((i: any) => i.sku);
  const { data: prods } = await db.from("products").select("sku, shopify_variant_id").in("sku", skus);
  const variantBySku: Record<string, string> = {};
  (prods || []).forEach((p: any) => { if (p.shopify_variant_id) variantBySku[p.sku] = p.shopify_variant_id; });

  const line_items = (ord.items || []).map((i: any) => {
    const isFree = Number(i.price) === 0;
    if (variantBySku[i.sku]) {
      const line: any = { variant_id: Number(variantBySku[i.sku]), quantity: i.qty };
      /* FREE lines (BOGO48 bonus units, etc.) still pin to the variant
         so inventory decrements correctly for the full doubled
         shipment, but a 100% applied_discount zeroes the line so the
         customer isn't charged for the bonus. Without this, Shopify
         would price the free line at the catalog rate and double-bill
         the customer. */
      if (isFree) {
        line.applied_discount = {
          value_type: "percentage",
          value: "100.0",
          description: (i.name && /FREE/.test(i.name)) ? i.name : "FREE",
        };
      }
      return line;
    }
    return { title: `${i.name} (${i.sku})`, price: String(i.price), quantity: i.qty };
  });

  const draft: any = {
    line_items,
    note: `Reflect CRM order · rep ${ord.rep_id || "—"} · ${ord.order_number || "draft"}`,
    tags: "reflect-crm",
    /* NOTE: 'use_customer_default_address' removed. It was suspected of
       causing Shopify's opaque "Record is invalid" 422s in certain
       account/address combinations. Explicit customer+email is enough. */
  };
  /* If the account isn't linked to a Shopify customer yet, push it now
     BEFORE we create the draft. Otherwise Shopify creates a bare customer
     during invoice payment whose default_address country_code silently
     defaults to 'AF' (Afghanistan — first ISO code alphabetically), which
     is what happened to ORD-1035. Pushing the account first gives Shopify
     a real customer with a US-anchored default address. */
  if (ord.account && !ord.account.shopify_customer_id && ord.account.id) {
    try {
      const pushRes = await pushAccount(db, { account_id: ord.account.id });
      const newId = pushRes?.shopify_customer_id;
      if (newId) ord.account.shopify_customer_id = newId;
    } catch (e) {
      console.error("[shopify-sync] pre-order push_account failed:", (e as any)?.message || e);
      /* Continue anyway — a draft without a customer is still better than
         no draft at all; the country bug is preferable to a hard failure. */
    }
  }

  /* ALWAYS attach the CRM email to the draft. Previously we only set draft.email
     when there was no customer.id — that left drafts without an email whenever
     the linked Shopify customer record was missing/stale on the Shopify side.
     Setting draft.email in both cases guarantees the invoice has a send target. */
  if (ord.account?.shopify_customer_id) draft.customer = { id: Number(ord.account.shopify_customer_id) };
  if (ord.account?.email) draft.email = ord.account.email;
  if (ord.promo_code) draft.note += ` · promo ${ord.promo_code}`;

  /* SEND the account's structured shipping + billing address on the draft.
     Without this, Shopify's checkout re-prompts the customer for an address
     and re-calculates shipping from its zones (which usually strips the CRM
     shipping charge). With it, checkout uses these fields as-is. */
  const acct = ord.account || {};
  const bizStreet = acct.business_street || acct.business_address || null;
  const nameParts = (acct.billing_name || acct.business_name || "").trim().split(/\s+/);
  if (bizStreet && acct.business_city && acct.business_state && acct.business_zip) {
    const shipAddr = {
      address1: bizStreet,
      address2: acct.business_suite || undefined,
      city: acct.business_city,
      province: acct.business_state,
      province_code: acct.business_state,
      zip: acct.business_zip,
      country: "United States",
      country_code: "US",
      country_name: "United States",
      first_name: nameParts[0] || acct.business_name || "Account",
      last_name: nameParts.slice(1).join(" ") || "",
      company: acct.business_name || undefined,
      phone: acct.business_phone || acct.cell || undefined,
    };
    draft.shipping_address = shipAddr;
    /* Billing: prefer the account's separate billing block if fully set,
       else fall back to the shipping address. */
    const billStreet = acct.billing_street || acct.billing_address || null;
    if (billStreet && acct.billing_city && acct.billing_state && acct.billing_zip) {
      draft.billing_address = {
        address1: billStreet,
        address2: acct.billing_suite || undefined,
        city: acct.billing_city,
        province: acct.billing_state,
        province_code: acct.billing_state,
        zip: acct.billing_zip,
        country: "United States",
        country_code: "US",
        country_name: "United States",
        first_name: nameParts[0] || acct.business_name || "Account",
        last_name: nameParts.slice(1).join(" ") || "",
        company: acct.business_name || undefined,
        phone: acct.business_phone || acct.cell || undefined,
      };
    } else {
      draft.billing_address = shipAddr;
    }
  }

  if (Number(ord.shipping) > 0) {
    /* custom:true marks this as a merchant-defined charge that Shopify
       should preserve at checkout rather than replace with a shipping-zone
       calculation. Combined with an explicit shipping_address above, the
       $30 (or whatever) survives all the way to invoice + payment. */
    draft.shipping_line = { title: "Shipping", price: String(ord.shipping), custom: true };
  }
  if (ord.tax_exempt) draft.tax_exempt = true;

  /* Always log the payload BEFORE the Shopify call, unconditionally.
     Uses status='success' just to pass the CHECK constraint — real
     purpose is diagnostic capture we can query later.
     This log will fire whether Shopify accepts or rejects. */
  try {
    await db.from("shopify_sync_log").insert({
      action: "create_draft_order:attempt",
      status: "success",
      detail: {
        order_id: orderId,
        payload_sent: { draft_order: draft },
      },
    });
  } catch (_) { /* never break the flow */ }
  /* Also console.error to Deno stdout for the Logs tab */
  console.error("[shopify-sync] Attempting draft_order create with payload:", JSON.stringify(draft));

  /* Wrap the Shopify call so we can log the error alongside the payload */
  let body: any;
  try {
    const res = await shopifyFetch(db, "draft_orders.json", {
      method: "POST",
      body: JSON.stringify({ draft_order: draft }),
    });
    body = res.body;
  } catch (e: any) {
    console.error("[shopify-sync] Shopify rejected draft_order:", e?.message || String(e));
    try {
      await db.from("shopify_sync_log").insert({
        action: "create_draft_order:rejected",
        status: "error",
        detail: {
          error: e?.message || String(e),
          payload_sent: { draft_order: draft },
          order_id: orderId,
        },
      });
    } catch (_) { /* never break the flow */ }
    /* Mark failed BEFORE throwing so the retry queue schedules a next
       attempt. Client sees the error immediately AND the poller picks
       the order back up on backoff. */
    await markFailed(e?.message || String(e));
    throw e;
  }
  const draftId = body?.draft_order?.id ? String(body.draft_order.id) : null;
  const invoiceUrl = body?.draft_order?.invoice_url || null;
  if (draftId) {
    await db.from("orders").update({
      shopify_draft_order_id: draftId,
      shopify_status: "draft",
      shopify_invoice_url: invoiceUrl,
    }).eq("id", orderId);
  }

  /* Auto-send invoice — kicks the Shopify email flow so the customer
     receives a pay-invoice link immediately. Without this the draft
     sits in Shopify Drafts and requires manual "Send invoice" click.
     Reference: https://shopify.dev/docs/api/admin-rest/latest/resources/draftorder#post-draft-orders-draft-order-id-send-invoice */
  let invoiceSent = false;
  let invoiceSendError: string | null = null;
  let invoiceSentTo: string | null = null;
  /* Honor overrideTo so a resend that fell through here (stored draft
     404 → cleared → create fresh) still delivers to the recipient the
     rep chose. Without this the override was silently discarded and
     the invoice went to the account's primary email. */
  const sendTo = overrideTo || ord.account?.email || null;
  if (draftId && (payload?.send_invoice !== false)) {
    if (!sendTo) {
      invoiceSendError = "No customer email on the account — cannot auto-send invoice. Add an email to the account or send it manually from Shopify.";
    } else {
      try {
        /* No BCC — Shopify's send_invoice rejects any BCC address that
           isn't a staff user on the store (422 "<email> is not a valid
           bcc address"), which killed every send_invoice call that tried
           to BCC a rep's gmail. Reps see the outcome in the CRM; a BCC
           copy is not worth losing the customer's invoice over.

           Subject is explicitly set to "Lip TX Invoice" per merchant
           request so the recipient's inbox shows a branded, recognizable
           subject line instead of Shopify's default "Invoice from
           [Shop]". */
        const invoicePayload: any = {
          draft_order_invoice: {
            to: sendTo,
            subject: "Lip TX Invoice",
          }
        };
        await shopifyFetch(db, `draft_orders/${draftId}/send_invoice.json`, {
          method: "POST",
          body: JSON.stringify(invoicePayload),
        });
        invoiceSent = true;
        invoiceSentTo = sendTo;
        /* Update CRM order to reflect the sent state */
        await db.from("orders").update({
          shopify_status: "invoice_sent",
        }).eq("id", orderId);
      } catch (e: any) {
        invoiceSendError = "Draft created but invoice send failed: " + (e?.message || String(e)) + " — send manually from Shopify Drafts.";
      }
    }
  }

  /* Mark the retry queue entry as resolved. Even if invoice_send failed
     (invoiceSendError set) but the draft was created, we consider the
     push "succeeded" — the draft exists in Shopify, admin can re-send
     the invoice manually from the CRM's Re-send button. Leaving it in
     pending_retry would produce duplicate drafts on next retry. */
  if (draftId) {
    await markSucceeded();
  } else {
    await markFailed("No draft ID returned from Shopify");
  }
  return {
    created: true,
    shopify_draft_order_id: draftId,
    invoice_url: invoiceUrl,
    invoice_sent: invoiceSent,
    invoice_send_error: invoiceSendError,
    sent_to: invoiceSentTo,
    override_used: invoiceSent && !!overrideTo && overrideTo !== (ord.account?.email || ""),
    /* When this path ran because of a 404 fall-through from a resend
       request, surface that to the client so the UI phrases the banner
       as "re-sent" rather than "sent" for the first time. */
    resent: forceResend,
  };
}

async function getOrderStatus(db: any, payload: any) {
  const orderId = payload?.order_id;
  if (!orderId) throw new Error("payload.order_id required");
  const { data: ord } = await db.from("orders").select("*").eq("id", orderId).single();
  if (!ord) throw new Error("Order not found");
  const shopifyId = ord.shopify_order_id || ord.shopify_draft_order_id;
  if (!shopifyId) return { linked: false, message: "Order not yet sent to Shopify." };

  const isDraft = !ord.shopify_order_id;
  const path = isDraft
    ? `draft_orders/${ord.shopify_draft_order_id}.json`
    : `orders/${ord.shopify_order_id}.json`;
  const { body } = await shopifyFetch(db, path);
  const o = body?.order || body?.draft_order || {};

  const tracking = (o.fulfillments || [])
    .flatMap((f: any) => f.tracking_numbers || [])
    .filter(Boolean);

  /* Draft status vs real-order status are different concepts. A draft
     returns o.status = 'open' | 'completed' — meaningless as a fulfillment
     signal, and overwriting shopify_status with 'open' on every poll used
     to clobber the invoice_sent state we set at draft creation. For drafts,
     only advance the status when the draft has actually been completed
     (customer paid the invoice and it converted to a real order). */
  const update: any = {};
  if (isDraft) {
    if (o.status === 'completed') {
      update.shopify_status = 'paid';
    }
    /* Otherwise keep whatever shopify_status the CRM already has
       ('draft' or 'invoice_sent'). Don't overwrite. */
  } else {
    /* Real order — use monotonic precedence to avoid regressing. */
    const incoming = o.fulfillment_status || o.financial_status || 'open';
    const cur = String(ord.shopify_status || '').toLowerCase();
    const rank: Record<string, number> = {
      "": 0, "open": 1, "pending": 2, "partially_paid": 3, "authorized": 4,
      "paid": 5, "partially_fulfilled": 6, "fulfilled": 7,
      "refunded": 8, "voided": 8, "cancelled": 9,
    };
    const curRank = rank[cur] ?? 0;
    const incRank = rank[String(incoming).toLowerCase()] ?? 0;
    update.shopify_status = incRank >= curRank ? incoming : ord.shopify_status;
  }
  if (tracking.length) update.tracking = tracking.join(", ");
  if (Object.keys(update).length) {
    await db.from("orders").update(update).eq("id", orderId);
  }
  return {
    linked: true,
    kind: isDraft ? "draft" : "order",
    financial_status: o.financial_status,
    fulfillment_status: o.fulfillment_status,
    status: o.status,
    tracking,
  };
}

/* Bulk-refresh payment status for every order the CRM thinks is still
   pending (shopify_status IN ('draft','invoice_sent')). Belt-and-
   suspenders for webhook drop-outs: whenever Supabase's JWT gate,
   Shopify's retry queue, or the network in between eats a payment
   webhook, this action pulls the current truth from Shopify.

   Uses the same per-order logic as get_order_status so the state
   machine (rank-based non-regression, draft→paid promotion, tracking
   pull) stays in one place. Stops as soon as it hits `maxOrders` so
   Shopify's REST rate limit (~2 req/sec) doesn't shake off a long tail.
   Returns a summary the client can toast to the user. */
async function syncPendingPayments(db: any, payload: any) {
  const maxOrders = Math.min(Number(payload?.max ?? 100), 200);
  const { data: pending, error } = await db.from("orders")
    .select("id, order_number, shopify_status, shopify_draft_order_id, shopify_order_id")
    .in("shopify_status", ["draft", "invoice_sent"])
    .eq("is_test", false)
    .not("shopify_draft_order_id", "is", null)
    .order("finalized_at", { ascending: true })
    .limit(maxOrders);
  if (error) throw new Error("Failed to list pending orders: " + error.message);
  const pendingList = pending || [];
  const changes: any[] = [];
  let promoted = 0, unchanged = 0, failed = 0;
  for (const ord of pendingList) {
    const before = ord.shopify_status;
    try {
      const res = await getOrderStatus(db, { order_id: ord.id });
      /* getOrderStatus already committed the update. Re-fetch just this
         row's status to know whether it advanced. */
      const { data: fresh } = await db.from("orders").select("shopify_status").eq("id", ord.id).single();
      const after = fresh?.shopify_status;
      if (after !== before) {
        promoted++;
        changes.push({ order_number: ord.order_number, from: before, to: after });
      } else {
        unchanged++;
      }
      /* Rate-limit courtesy: pause 300ms between calls so a burst of 21
         doesn't hit Shopify's 2-req/sec ceiling. */
      await new Promise((r) => setTimeout(r, 300));
    } catch (e: any) {
      failed++;
      console.warn(`[sync_pending_payments] ${ord.order_number} failed:`, e?.message || e);
    }
  }
  return {
    scanned:   pendingList.length,
    promoted,  /* orders whose shopify_status changed */
    unchanged, /* still pending in Shopify — customer hasn't paid yet */
    failed,
    changes,
  };
}

/* Register the four webhooks we care about via the GraphQL Admin API.
   Idempotent: existing subscriptions are detected and reported as "existing".
   Reference: https://shopify.dev/docs/api/admin-graphql/latest/mutations/webhookSubscriptionCreate
              https://shopify.dev/docs/api/admin-graphql/latest/enums/webhooksubscriptiontopic */
async function registerWebhooks(db: any) {
  const callbackUrl = `${SUPABASE_URL}/functions/v1/shopify-webhook`;
  /* Verified enum values from shopify.dev */
  const topics = [
    "ORDERS_PAID",
    "ORDERS_FULFILLED",
    "ORDERS_UPDATED",
    "ORDERS_CANCELLED",
    "REFUNDS_CREATE",
    "PRODUCTS_UPDATE",
    "INVENTORY_LEVELS_UPDATE",
  ];

  /* 1. Read existing subscriptions for our callback URL */
  const existingQuery = `{
    webhookSubscriptions(first: 100) {
      edges { node { id topic endpoint { __typename ... on WebhookHttpEndpoint { callbackUrl } } } }
    }
  }`;
  const existingData = await shopifyGraphQL(db, existingQuery);
  const existing = new Set<string>();
  for (const edge of (existingData?.webhookSubscriptions?.edges || [])) {
    const t = edge?.node?.topic;
    const url = edge?.node?.endpoint?.callbackUrl;
    if (t && url === callbackUrl) existing.add(t);
  }

  /* 2. Create the ones that aren't already registered */
  const mutation = `mutation($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
    webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) {
      webhookSubscription { id topic }
      userErrors { field message }
    }
  }`;
  const results: any[] = [];
  for (const topic of topics) {
    if (existing.has(topic)) {
      results.push({ topic, status: "existing" });
      continue;
    }
    const r = await shopifyGraphQL(db, mutation, {
      topic,
      sub: { callbackUrl, format: "JSON" },
    });
    const created = r?.webhookSubscriptionCreate?.webhookSubscription;
    const errors  = r?.webhookSubscriptionCreate?.userErrors || [];
    if (errors.length) {
      results.push({ topic, status: "error", errors });
    } else {
      results.push({ topic, status: "created", id: created?.id });
    }
  }
  return { callback_url: callbackUrl, results };
}
