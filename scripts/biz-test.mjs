/* biz-test.mjs — '영업비밀' 계정·key 서버 로직 검증 (가짜 KV, 네트워크 없음)
   실행: npm run biz:test */
import assert from "node:assert/strict";
import { bizRoute, BIZ_MENUS } from "../worker/src/biz.js";

function fakeKv() {
  const m = new Map();
  return {
    m,
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
    async list({ prefix }) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; }
  };
}
const env = { BIZ: fakeKv(), JWT_SECRET: "test-secret" };
const req = (token) => ({ headers: { get: (h) => (h === "Authorization" && token ? "Bearer " + token : null) } });
const DAY = 86400000;
let now = Date.UTC(2026, 11, 8, 3, 0, 0); // 2026-12-08 12:00 KST
const call = (action, body, token, admin = false) => bizRoute(action, body, req(token), env, async () => admin, now);
const adminCall = (body) => call("admin", body, null, true);
let n = 0;
const ok = (name) => console.log(`  ✓ ${++n}. ${name}`);

// 관리자 인증
assert.equal((await call("admin", { action: "list" })).status, 401); ok("관리자 로그인 없이 관리 기능 거부");

// 계정 생성
assert.equal((await adminCall({ action: "create", id: "A!" })).status, 400); ok("잘못된 ID 거부");
let r = await adminCall({ action: "create", id: "Hong01", memo: "홍길동" });
assert.equal(r.status, 200); assert.equal(r.data.accounts[0].id, "hong01"); assert.equal(r.data.accounts[0].keyState, "none"); ok("계정 생성 (소문자로 통일, key 없음)");
assert.equal((await adminCall({ action: "create", id: "hong01" })).status, 409); ok("같은 ID 중복 거부");
assert.ok(!env.BIZ.m.get("a:hong01").includes("dor6\"")); assert.ok(!JSON.parse(env.BIZ.m.get("a:hong01")).password); ok("암호 원문을 저장하지 않음");

// 로그인
assert.equal((await call("login", { id: "hong01", password: "wrong" })).status, 401);
assert.equal((await call("login", { id: "nobody", password: "dor6" })).status, 401); ok("틀린 암호·없는 ID는 같은 응답");
r = await call("login", { id: "HONG01", password: "dor6" });
assert.equal(r.status, 200); assert.equal(r.data.mustChange, true); assert.equal(r.data.keyState, "none"); assert.deepEqual(r.data.menus, []); ok("초기 암호 로그인 → 암호 변경 필요");
let token = r.data.token;

// 사용자 토큰으로 관리자 기능 불가 (관리자 확인 함수가 false인 상황)
assert.equal((await call("admin", { action: "list" }, token)).status, 401); ok("사용자 토큰으로 관리 기능 불가");

// 암호 변경 전 key 등록 불가
assert.equal((await call("activate", { key: "x" }, token)).status, 400); ok("암호 변경 전에는 key 등록 불가");

// 암호 변경
assert.equal((await call("password", { current: "dor6", next: "dor6" }, token)).status, 400);
assert.equal((await call("password", { current: "dor6", next: "abc" }, token)).status, 400);
assert.equal((await call("password", { current: "nope", next: "newpass1" }, token)).status, 400); ok("초기 암호와 같음·너무 짧음·현재 암호 틀림 거부");
r = await call("password", { current: "dor6", next: "newpass1" }, token);
assert.equal(r.status, 200); assert.equal(r.data.mustChange, false); ok("암호 변경");
assert.equal((await call("session", {}, token)).status, 401); ok("암호 변경 전 토큰은 더 못 씀");
token = r.data.token;
assert.equal((await call("session", {}, token)).status, 200);
assert.equal((await call("login", { id: "hong01", password: "dor6" })).status, 401);
assert.equal((await call("login", { id: "hong01", password: "newpass1" })).status, 200); ok("새 암호로만 로그인");

// key 발급
assert.equal((await adminCall({ action: "issue", id: "hong01", expires: "2026-13-40", menus: ["refresh"] })).status, 400);
assert.equal((await adminCall({ action: "issue", id: "hong01", expires: "2026-12-31", menus: ["nothing"] })).status, 400); ok("잘못된 기한·메뉴 거부");
r = await adminCall({ action: "issue", id: "hong01", expires: "2026-12-31", menus: ["refresh"] });
assert.equal(r.status, 200); assert.match(r.data.key, /^DOR6-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
const key1 = r.data.key;
assert.equal(r.data.accounts[0].keyState, "pending"); ok("key 발급 (형식 DOR6-XXXX-XXXX-XXXX, 입력 전 상태)");

// key 등록
assert.equal((await call("activate", { key: "DOR6-AAAA-AAAA-AAAA" }, token)).status, 400); ok("틀린 key 거부");
r = await call("activate", { key: key1.toLowerCase().replace(/-/g, " ") }, token);
assert.equal(r.status, 200); assert.equal(r.data.keyState, "active"); assert.deepEqual(r.data.menus, ["refresh"]); assert.equal(r.data.expires, "2026-12-31"); ok("key 등록 (대소문자·구분 기호 무시) → 메뉴 사용 가능");

// 다른 계정은 그 key를 쓸 수 없음
await adminCall({ action: "create", id: "kim02" });
let t2 = (await call("login", { id: "kim02", password: "dor6" })).data.token;
t2 = (await call("password", { current: "dor6", next: "kimpass" }, t2)).data.token;
assert.equal((await call("activate", { key: key1 }, t2)).status, 400); ok("다른 계정에서는 남의 key 거부");

// 기한
now = Date.UTC(2026, 11, 31, 14, 59, 0); // 12-31 23:59 KST
assert.equal((await call("session", {}, (await call("login", { id: "hong01", password: "newpass1" })).data.token)).data.keyState, "active");
now = Date.UTC(2026, 11, 31, 15, 0, 1);  // 2027-01-01 00:00:01 KST
r = await call("login", { id: "hong01", password: "newpass1" });
assert.equal(r.data.keyState, "expired"); assert.deepEqual(r.data.menus, []); ok("기한 날짜의 한국 시간 자정까지 사용, 이후 만료");
token = r.data.token;

// 기한 연장 → 다시 입력 없이 사용
r = await adminCall({ action: "update", id: "hong01", expires: "2027-06-30", menus: ["refresh"] });
assert.equal(r.status, 200);
assert.equal((await call("session", {}, token)).data.keyState, "active"); ok("기한 연장하면 key 재입력 없이 다시 사용");

// 회수
await adminCall({ action: "revoke", id: "hong01" });
r = await call("session", {}, token);
assert.equal(r.data.keyState, "revoked"); assert.deepEqual(r.data.menus, []);
assert.equal((await call("activate", { key: key1 }, token)).status, 400); ok("회수하면 즉시 사용 불가, 같은 key 재등록 불가");

// 재발급 → 새 key 입력 필요
r = await adminCall({ action: "issue", id: "hong01", expires: "2027-06-30", menus: ["refresh"] });
const key2 = r.data.key; assert.notEqual(key1, key2);
assert.equal((await call("session", {}, token)).data.keyState, "pending");
assert.equal((await call("activate", { key: key2 }, token)).data.keyState, "active"); ok("재발급하면 새 key를 입력해야 사용");

// 정지
await adminCall({ action: "disable", id: "hong01", disabled: true });
assert.equal((await call("session", {}, token)).status, 403);
assert.equal((await call("login", { id: "hong01", password: "newpass1" })).status, 403);
await adminCall({ action: "disable", id: "hong01", disabled: false });
assert.equal((await call("session", {}, token)).status, 200); ok("정지하면 로그인·사용 불가, 풀면 복구");

// 암호 초기화
await adminCall({ action: "reset", id: "hong01" });
assert.equal((await call("session", {}, token)).status, 401);
r = await call("login", { id: "hong01", password: "dor6" });
assert.equal(r.data.mustChange, true); assert.equal(r.data.keyState, "active"); ok("암호 초기화 → 이전 토큰 무효, 초기 암호로 로그인 후 다시 변경 (key는 유지)");

// 잠금
for (let i = 0; i < 5; i++) await call("login", { id: "kim02", password: "bad" });
assert.equal((await call("login", { id: "kim02", password: "kimpass" })).status, 429); ok("암호 5회 틀리면 잠금");
env.BIZ.m.delete("f:kim02");
assert.equal((await call("login", { id: "kim02", password: "kimpass" })).status, 200); ok("잠금 시간이 지나면 다시 로그인");

// 토큰 만료·위조
now += 13 * 3600 * 1000;
assert.equal((await call("session", {}, t2)).status, 401); ok("12시간 지난 토큰 거부");
assert.equal((await call("session", {}, "abc.def")).status, 401); ok("위조 토큰 거부");

// 삭제
r = await adminCall({ action: "delete", id: "kim02" });
assert.deepEqual(r.data.accounts.map((a) => a.id), ["hong01"]);
assert.equal([...env.BIZ.m.keys()].filter((k) => k.endsWith(":kim02")).length, 0); ok("계정 삭제 (관련 값 모두 제거)");
assert.deepEqual((await adminCall({ action: "list" })).data.menus, BIZ_MENUS); ok("관리 화면용 메뉴 목록 제공");

console.log(`\n통과 ${n}개`);
