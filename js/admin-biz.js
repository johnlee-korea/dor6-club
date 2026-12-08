/* admin-biz.js — 관리자 패널 '영업비밀-계정' 탭 (v2.30.0)
   프로그램 로그인 계정과 사용 권한 key(사용 기한·허용 메뉴)를 관리한다.
   서버: Worker /biz/admin (worker/src/biz.js) — 관리자 로그인 토큰 필요.
   설계 의도: 서버가 동작마다 최신 목록을 함께 돌려주므로, 화면은 받은 목록을 그대로 다시 그린다. */

(function () {
  const $ = (id) => document.getElementById(id);
  let state = { accounts: [], menus: [] };
  let openForm = null;   // 지금 펼쳐 둔 key 설정 칸: { id, mode: "issue" | "update" }
  let lastKey = null;    // 방금 발급한 key: { id, key } — 눈에 띄게 한 번 보여 준다

  const STATUS = {
    disabled: ["정지", "var(--danger)"],
    mustChange: ["암호 미변경", "var(--text-muted)"],
    none: ["key 미발급", "var(--text-muted)"],
    pending: ["key 입력 대기", "var(--gold)"],
    expired: ["기간 만료", "var(--danger)"],
    revoked: ["key 회수됨", "var(--danger)"],
    active: ["사용 중", "var(--ok)"]
  };

  function statusOf(a) {
    if (a.disabled) return STATUS.disabled;
    if (a.keyState !== "active" && a.keyState !== "none") return STATUS[a.keyState];
    if (a.mustChange) return STATUS.mustChange;
    return STATUS[a.keyState];
  }

  const menuName = (id) => (state.menus.find((m) => m.id === id) || { name: id }).name;
  const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "없음");

  function defaultExpiry() {
    const d = new Date(Date.now() + 30 * 86400000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function daysLeft(expires) {
    const end = new Date(expires + "T23:59:59+09:00").getTime();
    const days = Math.ceil((end - Date.now()) / 86400000);
    return days > 0 ? `${days}일 남음` : "지남";
  }

  function setMsg(text, isError) {
    const el = $("biz-msg");
    if (!el) return;
    el.innerHTML = text ? `<span style="color:${isError ? "var(--danger)" : "var(--ok)"};">${escapeHtml(text)}</span>` : "";
  }

  /* 서버 호출 → 받은 목록으로 다시 그림 */
  async function run(body, confirmText) {
    if (confirmText && !confirm(confirmText)) return null;
    setMsg("처리 중…");
    try {
      const data = await auth.call("/biz/admin", body);
      state = { accounts: data.accounts || [], menus: data.menus || [] };
      if (data.key) lastKey = { id: body.id.trim().toLowerCase(), key: data.key };
      setMsg(data.message || "");
      render();
      return data;
    } catch (e) {
      console.error("[영업비밀-계정] 요청 실패:", body.action, e);
      setMsg(e.message, true);
      return null;
    }
  }

  function keyFormHtml(a) {
    const mode = openForm.mode;
    const cur = a.key || {};
    const expires = mode === "update" && cur.expires ? cur.expires : defaultExpiry();
    const picked = mode === "update" && cur.menus ? cur.menus : state.menus.map((m) => m.id);
    return `
      <div class="biz-form" style="margin-top:var(--sp-3);padding:var(--sp-3);border:1px solid var(--border);border-radius:var(--radius);">
        <div class="field">
          <label>사용 기한 (이 날짜까지 사용)</label>
          <input class="input" type="date" data-biz-expires value="${expires}">
        </div>
        <div class="field">
          <label>접근 허용 메뉴</label>
          <div style="display:flex;flex-wrap:wrap;gap:var(--sp-3);">
            ${state.menus.map((m) => `
              <label style="display:flex;align-items:center;gap:6px;font-weight:400;">
                <input type="checkbox" data-biz-menu value="${escapeHtml(m.id)}" ${picked.includes(m.id) ? "checked" : ""}> ${escapeHtml(m.name)}
              </label>`).join("")}
          </div>
        </div>
        <div style="display:flex;gap:var(--sp-2);">
          <button class="btn primary" data-biz-act="submit-key" data-id="${escapeHtml(a.id)}">${mode === "issue" ? (a.key ? "새 key 발급 (기존 key는 못 쓰게 됨)" : "key 발급") : "저장"}</button>
          <button class="btn" data-biz-act="close-form">취소</button>
        </div>
      </div>`;
  }

  function accountHtml(a) {
    const [label, color] = statusOf(a);
    const k = a.key;
    const fresh = lastKey && lastKey.id === a.id;
    const keyLine = k
      ? `<div style="margin-top:var(--sp-2);font-size:var(--fs-sm);">
           <code style="font-size:var(--fs-md);user-select:all;${k.revoked ? "text-decoration:line-through;opacity:.6;" : ""}">${escapeHtml(k.key)}</code>
           <button class="btn" data-biz-act="copy" data-key="${escapeHtml(k.key)}" style="padding:2px 8px;margin-left:6px;">복사</button>
           <div style="color:var(--text-muted);margin-top:4px;">기한 ${escapeHtml(k.expires)} (${daysLeft(k.expires)}) · 메뉴 ${k.menus.map(menuName).map(escapeHtml).join(", ")}</div>
         </div>`
      : `<div style="margin-top:var(--sp-2);font-size:var(--fs-sm);color:var(--text-muted);">발급된 key가 없습니다.</div>`;
    const open = openForm && openForm.id === a.id;
    return `
      <div class="biz-row" style="padding:var(--sp-3) 0;border-bottom:1px solid var(--border);">
        <div style="display:flex;align-items:center;gap:var(--sp-2);flex-wrap:wrap;">
          <strong>${escapeHtml(a.id)}</strong>
          ${a.memo ? `<span style="color:var(--text-muted);font-size:var(--fs-sm);">${escapeHtml(a.memo)}</span>` : ""}
          <span class="badge" style="color:${color};border-color:${color};">${label}</span>
          ${a.mustChange && statusOf(a) !== STATUS.mustChange ? `<span style="color:var(--text-muted);font-size:var(--fs-sm);">· 암호 미변경</span>` : ""}
          <span style="margin-left:auto;color:var(--text-muted);font-size:var(--fs-sm);">마지막 로그인 ${fmtTime(a.lastLoginAt)}</span>
        </div>
        ${fresh ? `<div style="margin-top:var(--sp-2);padding:var(--sp-2) var(--sp-3);border:1px solid var(--ok);border-radius:var(--radius);font-size:var(--fs-sm);">✅ 새 key가 발급됐습니다. 아래 key를 사용자에게 전달하세요.</div>` : ""}
        ${keyLine}
        <div style="display:flex;flex-wrap:wrap;gap:var(--sp-2);margin-top:var(--sp-3);">
          <button class="btn" data-biz-act="open-issue" data-id="${escapeHtml(a.id)}">${k ? "key 재발급" : "key 발급"}</button>
          ${k && !k.revoked ? `<button class="btn" data-biz-act="open-update" data-id="${escapeHtml(a.id)}">기한·메뉴 수정</button>
                               <button class="btn" data-biz-act="revoke" data-id="${escapeHtml(a.id)}">key 회수</button>` : ""}
          <button class="btn" data-biz-act="reset" data-id="${escapeHtml(a.id)}">암호 초기화</button>
          <button class="btn" data-biz-act="disable" data-id="${escapeHtml(a.id)}" data-on="${a.disabled ? "0" : "1"}">${a.disabled ? "정지 풀기" : "정지"}</button>
          <button class="btn" data-biz-act="delete" data-id="${escapeHtml(a.id)}" style="color:var(--danger);">삭제</button>
        </div>
        ${open ? keyFormHtml(a) : ""}
      </div>`;
  }

  function render() {
    const box = $("biz-accounts");
    if (!box) return;
    box.innerHTML = state.accounts.length
      ? state.accounts.map(accountHtml).join("")
      : emptyState("등록된 계정이 없습니다. 위에서 ID를 만들어 주세요.");
  }

  async function onClick(e) {
    const btn = e.target.closest("[data-biz-act]");
    if (!btn) return;
    const act = btn.dataset.bizAct;
    const id = btn.dataset.id;

    if (act === "copy") {
      try {
        await navigator.clipboard.writeText(btn.dataset.key);
        btn.textContent = "복사됨";
      } catch (err) {
        console.warn("[영업비밀-계정] 복사 실패 — key를 길게 눌러 직접 복사하세요:", err);
        setMsg("자동 복사가 안 되는 환경입니다. key를 직접 선택해 복사하세요.", true);
      }
      return;
    }
    if (act === "open-issue" || act === "open-update") {
      const mode = act === "open-issue" ? "issue" : "update";
      openForm = openForm && openForm.id === id && openForm.mode === mode ? null : { id, mode };
      render();
      return;
    }
    if (act === "close-form") { openForm = null; render(); return; }

    if (act === "submit-key") {
      const form = btn.closest(".biz-form");
      const expires = form.querySelector("[data-biz-expires]").value;
      const menus = [...form.querySelectorAll("[data-biz-menu]:checked")].map((c) => c.value);
      const mode = openForm.mode;
      const done = await run({ action: mode, id, expires, menus });
      if (done) { openForm = null; render(); }
      return;
    }
    if (act === "revoke") return run({ action: "revoke", id }, `'${id}' 계정의 key를 회수할까요?\n회수하면 바로 프로그램을 쓸 수 없게 됩니다.`);
    if (act === "reset") return run({ action: "reset", id }, `'${id}' 계정의 암호를 초기 암호(dor6)로 되돌릴까요?\n다음 로그인 때 다시 암호를 바꿔야 합니다.`);
    if (act === "disable") {
      const on = btn.dataset.on === "1";
      return run({ action: "disable", id, disabled: on }, on ? `'${id}' 계정을 정지할까요? (나중에 풀 수 있습니다)` : null);
    }
    if (act === "delete") {
      if (lastKey && lastKey.id === id) lastKey = null;
      return run({ action: "delete", id }, `'${id}' 계정을 삭제할까요?\n계정과 key가 모두 지워지며 되돌릴 수 없습니다.`);
    }
  }

  async function createAccount() {
    const id = $("biz-new-id").value.trim();
    const memo = $("biz-new-memo").value.trim();
    if (!id) { setMsg("ID를 입력하세요.", true); return; }
    const done = await run({ action: "create", id, memo });
    if (done) { $("biz-new-id").value = ""; $("biz-new-memo").value = ""; }
  }

  let wired = false;
  /* 탭을 열 때 호출 (js/admin.js) */
  window.loadBizAdmin = async function () {
    if (!wired) {
      wired = true;
      $("biz-accounts").addEventListener("click", onClick);
      $("biz-create-btn").addEventListener("click", createAccount);
      $("biz-new-id").addEventListener("keydown", (e) => { if (e.key === "Enter") createAccount(); });
      $("biz-reload-btn").addEventListener("click", () => run({ action: "list" }));
    }
    await run({ action: "list" });
  };
})();
