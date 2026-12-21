// Настройки защиты + умная сортировка и закрепление чатов
(function () {
  const api = (url, method, body) => fetch(url, { method, headers: { ...authHeaders(), "Content-Type": "application/json" }, body: body && JSON.stringify(body) }).then((r) => r.json());
  const pins = () => { try { return JSON.parse(localStorage.getItem("zumoPins") || "[]"); } catch { return []; } };
  window.sortChatList = function () {
    const wrap = document.getElementById("privateChats"), p = pins();
    const rank = (el) => [el.dataset.kind === "saved" ? 2 : p.includes(el.dataset.chat) ? 1 : 0, +el.dataset.unread || 0, +el.dataset.last || 0];
    [...wrap.children].sort((a, b) => { const x = rank(a), y = rank(b); return y[0] - x[0] || y[1] - x[1] || y[2] - x[2]; })
      .forEach((el) => { el.classList.toggle("pinned-chat", p.includes(el.dataset.chat)); wrap.appendChild(el); });
  };
  document.addEventListener("contextmenu", (e) => {
    const el = e.target.closest("#privateChats .chatitem");
    if (!el || el.dataset.kind === "saved") return;
    e.preventDefault();
    const p = pins(), k = el.dataset.chat;
    localStorage.setItem("zumoPins", JSON.stringify(p.includes(k) ? p.filter((x) => x !== k) : [...p, k]));
    sortChatList();
  });
  const box = document.createElement("div");
  box.className = "settingsblock";
  box.innerHTML = `<div class="blocktitle">Защита и антиспам</div>
    <p id="spStatus"></p>
    <label><input type="checkbox" id="spBlock"> Не принимать личные сообщения от аккаунтов под проверкой (от тех, кому вы ещё не писали)</label>
    <textarea id="spText" maxlength="500" placeholder="Если ограничение ошибочное, опишите ситуацию"></textarea>
    <button class="btn ghost full" id="spSend">Обжаловать</button>`;
  document.querySelector(".settingsscroll").prepend(box);
  const $ = (id) => box.querySelector("#" + id);
  const load = () => api("/api/antispam/me", "GET").then((d) => {
    if (!d.ok) return;
    $("spBlock").checked = d.blockSuspicious;
    $("spStatus").textContent = d.until > Date.now() ? `Отправка ограничена до ${new Date(d.until).toLocaleTimeString()}: ${d.reason}` : "Ограничений нет.";
  }).catch(() => {});
  $("spBlock").onchange = (e) => api("/api/antispam/me", "PUT", { blockSuspicious: e.target.checked });
  $("spSend").onclick = () => api("/api/antispam/appeal", "POST", { text: $("spText").value }).then((d) => alert(d.ok ? "Обращение отправлено" : d.error));
  box.addEventListener("pointerenter", load);
  load();
})();
