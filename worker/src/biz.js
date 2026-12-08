/* ============================================================
   biz.js — '영업비밀' 프로그램 계정·사용 권한 key 관리 (v2.30.0)

   역할
     - 데스크톱 프로그램의 로그인 / 암호 변경 / key 등록 / 권한 재확인
     - 관리자 페이지 '영업비밀-계정' 탭의 계정·key 관리

   설계 의도
     - 계정 정보는 GitHub 저장소(공개)에 둘 수 없으므로 Cloudflare KV(BIZ)에만 저장한다.
     - 암호 원문은 저장하지 않는다: 계정별 임의값(salt) + 서버 비밀값으로 HMAC-SHA256.
       (무료 플랜 CPU 10ms 한도 때문에 반복 횟수가 많은 방식은 쓰지 못한다)
     - 사용자 토큰은 관리자 토큰과 다른 비밀값으로 서명한다 → 사용자 토큰으로 관리자 기능을 쓸 수 없다.
     - key는 발급받은 계정에서만 쓸 수 있고, 계정당 유효한 key는 하나다.

   KV 키
     a:<id>  계정  { id, memo, salt, passHash, pwVersion, mustChange, disabled, activatedKey, createdAt, lastLoginAt }
     k:<id>  key   { key, expires:"YYYY-MM-DD", menus:[...], issuedAt, revoked }
     f:<id>  로그인 실패 횟수 (10분 뒤 자동 삭제)
     g:<id>  key 입력 실패 횟수 (10분 뒤 자동 삭제)
   ============================================================ */

/* 프로그램의 메뉴 목록 — 프로그램(MenuCatalog.cs)과 같은 id를 쓴다. 메뉴가 늘면 양쪽에 추가한다. */
export const BIZ_MENUS = [
  { id: "refresh", name: "갱신" },
  { id: "upgrade", name: "참석" },
];

export const INITIAL_PASSWORD = "dor6";
const USER_TOKEN_TTL = 60 * 60 * 12;   // 12시간
const LOCK_TTL = 600;                  // 실패 횟수 보관 시간(초) = 잠금 시간
const MAX_LOGIN_FAILS = 5;
const MAX_KEY_FAILS = 10;
const KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 헷갈리는 글자(0·O·1·I) 제외
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

const ok = (data) => ({ status: 200, data });
const fail = (status, error, extra) => ({ status, data: { error, ...(extra || {}) } });

/**
 * /biz/<action> 처리.
 * @param {string} action  경로의 /biz/ 뒷부분
 * @param {object} body    요청 본문
 * @param {Request} request
 * @param {object} env     BIZ(KV), JWT_SECRET
 * @param {() => Promise<any>} isAdmin  기존 관리자 로그인 확인 함수
 * @param {number} [now]   현재 시각(ms) — 테스트용
 */
export async function bizRoute(action, body, request, env, isAdmin, now = Date.now()) {
  if (!env.BIZ) return fail(500, "서버 저장소(BIZ)가 연결되지 않았습니다.");
  body = body || {};

  if (action === "login") return login(body, env, now);

  if (action === "admin") {
    if (!(await isAdmin())) return fail(401, "관리자 로그인이 필요합니다.");
    return admin(body, env, now);
  }

  if (action === "password" || action === "activate" || action === "session") {
    const auth = await currentUser(request, env, now);
    if (auth.error) return auth.error;
    if (action === "password") return changePassword(auth.account, body, env, now);
    if (action === "activate") return activate(auth.account, body, env, now);
    return ok(await stateOf(auth.account, env, now));
  }

  return fail(404, "알 수 없는 요청입니다.");
}

/* ---------- 사용자: 로그인 ---------- */

async function login(body, env, now) {
  const id = normalizeId(body.id);
  const pw = typeof body.password === "string" ? body.password : "";
  if (!id || !pw) return fail(400, "ID와 암호를 입력하세요.");

  const fails = Number(await env.BIZ.get("f:" + id)) || 0;
  if (fails >= MAX_LOGIN_FAILS)
    return fail(429, "암호를 여러 번 틀려 잠시 잠겼습니다. 10분 뒤에 다시 시도하세요.");

  const account = await getJson(env, "a:" + id);
  // 없는 ID와 틀린 암호를 구분해 알려 주지 않는다 (어떤 ID가 있는지 알아내지 못하게)
  if (!account || (await hashPassword(pw, account.salt, env)) !== account.passHash) {
    await env.BIZ.put("f:" + id, String(fails + 1), { expirationTtl: LOCK_TTL });
    return fail(401, "ID 또는 암호가 올바르지 않습니다.");
  }
  if (account.disabled) return fail(403, "사용이 정지된 계정입니다. 관리자에게 문의하세요.");

  if (fails) await env.BIZ.delete("f:" + id);
  account.lastLoginAt = now;
  await putJson(env, "a:" + id, account);

  return ok({ token: await userToken(account, env, now), ...(await stateOf(account, env, now)) });
}

/* ---------- 사용자: 암호 변경 ---------- */

async function changePassword(account, body, env, now) {
  const current = typeof body.current === "string" ? body.current : "";
  const next = typeof body.next === "string" ? body.next : "";
  if ((await hashPassword(current, account.salt, env)) !== account.passHash)
    return fail(400, "현재 암호가 올바르지 않습니다.");
  if (next.length < 4) return fail(400, "새 암호는 4자 이상이어야 합니다.");
  if (next.length > 64) return fail(400, "새 암호가 너무 깁니다. (64자 이하)");
  if (next === INITIAL_PASSWORD) return fail(400, "초기 암호와 같은 암호는 쓸 수 없습니다.");
  if (next === current) return fail(400, "지금 암호와 다른 암호를 입력하세요.");

  await setPassword(account, next, env);
  account.mustChange = false;
  await putJson(env, "a:" + account.id, account);
  // 암호가 바뀌면 이전 토큰은 못 쓰게 되므로 새 토큰을 준다
  return ok({ token: await userToken(account, env, now), ...(await stateOf(account, env, now)) });
}

/* ---------- 사용자: key 등록 ---------- */

async function activate(account, body, env, now) {
  if (account.mustChange) return fail(400, "먼저 암호를 변경하세요.");
  const entered = normalizeKey(body.key);
  if (!entered) return fail(400, "사용 권한 key를 입력하세요.");

  const fails = Number(await env.BIZ.get("g:" + account.id)) || 0;
  if (fails >= MAX_KEY_FAILS)
    return fail(429, "key를 여러 번 틀려 잠시 잠겼습니다. 10분 뒤에 다시 시도하세요.");

  const key = await getJson(env, "k:" + account.id);
  if (!key || key.revoked || normalizeKey(key.key) !== entered) {
    await env.BIZ.put("g:" + account.id, String(fails + 1), { expirationTtl: LOCK_TTL });
    return fail(400, "key가 올바르지 않습니다. 관리자에게 받은 key를 다시 확인하세요.");
  }
  if (isExpired(key, now))
    return fail(400, `이 key는 사용 기간이 끝났습니다. (${key.expires}까지) 관리자에게 문의하세요.`);

  if (fails) await env.BIZ.delete("g:" + account.id);
  account.activatedKey = key.key;
  await putJson(env, "a:" + account.id, account);
  return ok(await stateOf(account, env, now));
}

/* ---------- 관리자 ---------- */

async function admin(body, env, now) {
  const act = body.action;

  if (act === "list") return ok(await listAccounts(env, now));

  const id = normalizeId(body.id);
  if (!id) return fail(400, "ID는 영문 소문자·숫자·밑줄(_)·빼기(-) 3~20자로 입력하세요.");

  if (act === "create") {
    if (await env.BIZ.get("a:" + id)) return fail(409, `'${id}' 계정이 이미 있습니다.`);
    const account = { id, memo: cleanMemo(body.memo), pwVersion: 0, mustChange: true, disabled: false, activatedKey: null, createdAt: now, lastLoginAt: null };
    await setPassword(account, INITIAL_PASSWORD, env);
    await putJson(env, "a:" + id, account);
    return ok({ ...(await listAccounts(env, now, account)), message: `'${id}' 계정을 만들었습니다. 초기 암호는 ${INITIAL_PASSWORD} 입니다.` });
  }

  const account = await getJson(env, "a:" + id);
  if (!account) return fail(404, `'${id}' 계정을 찾을 수 없습니다.`);

  if (act === "delete") {
    await Promise.all(["a:", "k:", "f:", "g:"].map((p) => env.BIZ.delete(p + id)));
    return ok({ ...(await listAccounts(env, now, null, id)), message: `'${id}' 계정을 삭제했습니다.` });
  }

  if (act === "reset") {
    await setPassword(account, INITIAL_PASSWORD, env);
    account.mustChange = true;
    await putJson(env, "a:" + id, account);
    await env.BIZ.delete("f:" + id);
    return ok({ ...(await listAccounts(env, now, account)), message: `'${id}' 암호를 ${INITIAL_PASSWORD} 으로 초기화했습니다.` });
  }

  if (act === "disable") {
    account.disabled = !!body.disabled;
    await putJson(env, "a:" + id, account);
    return ok({ ...(await listAccounts(env, now, account)), message: account.disabled ? `'${id}' 계정을 정지했습니다.` : `'${id}' 계정의 정지를 풀었습니다.` });
  }

  if (act === "memo") {
    account.memo = cleanMemo(body.memo);
    await putJson(env, "a:" + id, account);
    return ok(await listAccounts(env, now, account));
  }

  if (act === "issue" || act === "update") {
    const expires = typeof body.expires === "string" ? body.expires.trim() : "";
    if (!isValidDate(expires)) return fail(400, "사용 기한을 날짜(예: 2027-01-31)로 입력하세요.");
    const menus = cleanMenus(body.menus);
    if (!menus.length) return fail(400, "접근을 허용할 메뉴를 하나 이상 고르세요.");

    let key;
    if (act === "issue") {
      // 새 key를 발급하면 이전 key는 못 쓰게 된다 (사용자는 새 key를 다시 입력해야 한다)
      key = { key: newKey(), expires, menus, issuedAt: now, revoked: false };
    } else {
      key = await getJson(env, "k:" + id);
      if (!key) return fail(404, "발급된 key가 없습니다. 먼저 key를 발급하세요.");
      key.expires = expires;
      key.menus = menus;
    }
    await putJson(env, "k:" + id, key);
    return ok({ ...(await listAccounts(env, now, account, null, { id, key })), key: key.key, message: act === "issue" ? `'${id}' 계정의 key를 발급했습니다.` : `'${id}' 계정의 key 설정을 바꿨습니다.` });
  }

  if (act === "revoke") {
    const key = await getJson(env, "k:" + id);
    if (!key) return fail(404, "발급된 key가 없습니다.");
    key.revoked = true;
    await putJson(env, "k:" + id, key);
    return ok({ ...(await listAccounts(env, now, account, null, { id, key })), message: `'${id}' 계정의 key를 회수했습니다.` });
  }

  return fail(400, "알 수 없는 관리 동작입니다.");
}

/**
 * 계정 목록. KV는 방금 쓴 값이 목록 조회에 바로 안 보일 수 있으므로,
 * 방금 바꾼 계정(fresh)·삭제한 ID(removedId)·방금 바꾼 key(freshKey)를 직접 반영한다.
 */
async function listAccounts(env, now, fresh, removedId, freshKey) {
  const ids = new Set();
  let cursor;
  do {
    const page = await env.BIZ.list({ prefix: "a:", cursor });
    for (const k of page.keys) ids.add(k.name.slice(2));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  if (fresh) ids.add(fresh.id);
  if (removedId) ids.delete(removedId);

  const accounts = [];
  await Promise.all([...ids].map(async (id) => {
    const account = fresh && fresh.id === id ? fresh : await getJson(env, "a:" + id);
    if (!account) return;
    const key = freshKey && freshKey.id === id ? freshKey.key : await getJson(env, "k:" + id);
    accounts.push({
      id: account.id,
      memo: account.memo || "",
      disabled: !!account.disabled,
      mustChange: !!account.mustChange,
      createdAt: account.createdAt || null,
      lastLoginAt: account.lastLoginAt || null,
      keyState: keyState(account, key, now),
      key: key ? { key: key.key, expires: key.expires, menus: key.menus, issuedAt: key.issuedAt, revoked: !!key.revoked } : null
    });
  }));
  accounts.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.id.localeCompare(b.id));
  return { accounts, menus: BIZ_MENUS };
}

/* ---------- 상태 계산 ---------- */

/** key 상태: none(발급 안 됨) · revoked(회수) · expired(기간 끝) · pending(발급됐지만 입력 전) · active(사용 가능) */
export function keyState(account, key, now) {
  if (!key) return "none";
  if (key.revoked) return "revoked";
  if (isExpired(key, now)) return "expired";
  if (account.activatedKey !== key.key) return "pending";
  return "active";
}

async function stateOf(account, env, now) {
  const key = await getJson(env, "k:" + account.id);
  const state = keyState(account, key, now);
  return {
    id: account.id,
    mustChange: !!account.mustChange,
    keyState: state,
    expires: key && state !== "none" ? key.expires : null,
    expiresAt: key && state !== "none" ? expiryMs(key.expires) : null,
    menus: state === "active" ? key.menus : [],
    menuCatalog: BIZ_MENUS,
    serverTime: now
  };
}

/** 기한 날짜의 한국 시간 자정(그날 끝)까지 쓸 수 있다. */
function expiryMs(date) {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y, m - 1, d + 1) - KST_OFFSET_MS;
}
function isExpired(key, now) { return now >= expiryMs(key.expires); }

function isValidDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/* ---------- 입력 정리 ---------- */

function normalizeId(v) {
  const id = typeof v === "string" ? v.trim().toLowerCase() : "";
  return /^[a-z0-9_-]{3,20}$/.test(id) ? id : "";
}
/** key는 대소문자·빼기·공백을 가리지 않고 비교한다 (손으로 옮겨 적을 때의 실수 허용) */
function normalizeKey(v) {
  return typeof v === "string" ? v.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
}
function cleanMemo(v) { return typeof v === "string" ? v.trim().slice(0, 60) : ""; }
function cleanMenus(v) {
  const valid = BIZ_MENUS.map((m) => m.id);
  return Array.isArray(v) ? valid.filter((id) => v.includes(id)) : [];
}

function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const chars = [...bytes].map((b) => KEY_ALPHABET[b % KEY_ALPHABET.length]).join("");
  return `DOR6-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

/* ---------- 암호·토큰 ---------- */

async function setPassword(account, password, env) {
  account.salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  account.passHash = await hashPassword(password, account.salt, env);
  account.pwVersion = (account.pwVersion || 0) + 1;
}

async function hashPassword(password, salt, env) {
  return hex(await hmacBytes(`${salt}:${password}`, env.JWT_SECRET + ":biz-password"));
}

async function userToken(account, env, now) {
  const body = b64url(new TextEncoder().encode(JSON.stringify({
    biz: account.id, pv: account.pwVersion, exp: Math.floor(now / 1000) + USER_TOKEN_TTL
  })));
  return `${body}.${b64url(await hmacBytes(body, env.JWT_SECRET + ":biz-token"))}`;
}

/** 요청의 사용자 토큰을 확인하고 계정을 돌려준다. 문제가 있으면 { error }. */
async function currentUser(request, env, now) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const expired = { error: fail(401, "로그인이 만료되었습니다. 다시 로그인하세요.") };
  const [body, sig] = token.split(".");
  if (!body || !sig) return expired;
  if (b64url(await hmacBytes(body, env.JWT_SECRET + ":biz-token")) !== sig) return expired;

  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(fromB64url(body))); } catch { return expired; }
  if (!payload.biz || !payload.exp || payload.exp * 1000 < now) return expired;

  const account = await getJson(env, "a:" + payload.biz);
  if (!account) return { error: fail(401, "계정을 찾을 수 없습니다. 관리자에게 문의하세요.") };
  if (account.disabled) return { error: fail(403, "사용이 정지된 계정입니다. 관리자에게 문의하세요.") };
  // 암호가 바뀌었거나 초기화됐으면 그 전에 받은 토큰은 쓸 수 없다
  if (payload.pv !== account.pwVersion) return expired;
  return { account };
}

async function hmacBytes(data, secret) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
}

/* ---------- 유틸 ---------- */

async function getJson(env, name) {
  const raw = await env.BIZ.get(name);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}
function putJson(env, name, value) { return env.BIZ.put(name, JSON.stringify(value)); }

function hex(bytes) { return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""); }
function b64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromB64url(s) {
  return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}
