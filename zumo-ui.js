// Новый интерфейс Zumo: шапка с меню, заголовок «Закреплённые», долгое нажатие, цветные иконки
(function () {
  const $ = (s) => document.querySelector(s);
  const head = $("#screenChats .screen-header");
  const bar = document.createElement("div");
  bar.className = "zbar";
  bar.innerHTML = `<button data-a="menu" title="Меню"><i class="fa-solid fa-bars"></i></button><b>Чаты</b>
    <button data-a="search" title="Поиск"><i class="fa-solid fa-magnifying-glass"></i></button><button data-a="edit" title="Новая группа"><i class="fa-solid fa-pen-to-square"></i></button>`;
  head.prepend(bar);
  const menu = document.createElement("div");
  menu.className = "zmenu hidden";
  const item = (a, icon, color, text) => `<button data-a="${a}"><i class="fa-solid ${icon}" style="background:${color}"></i>${text}</button>`;
  menu.innerHTML = `<div>${item("profile", "fa-user", "#1677ff", "Мой профиль")}${item("saved", "fa-bookmark", "#0ea5a4", "Избранное")}${item("edit", "fa-users", "#22a559", "Создать группу")}${item("channel", "fa-bullhorn", "#e8871e", "Создать канал")}${item("settings", "fa-gear", "#64748b", "Настройки")}</div>`;
  document.body.append(menu);
  const actions = {
    menu: () => menu.classList.remove("hidden"),
    search: () => { head.classList.toggle("searching"); $("#searchInput").focus(); },
    edit: () => openCreateGroupModal(false), channel: () => openCreateGroupModal(true),
    profile: () => switchTab("profile"), settings: () => switchTab("settings"), saved: () => openChat(me.username)
  };
  const click = (e) => {
    const b = e.target.closest("[data-a]");
    if (b || e.target === menu) menu.classList.add("hidden");
    if (b) actions[b.dataset.a]();
  };
  bar.onclick = click; menu.onclick = click;

  // Закреплённые: отдельная группа с заголовком. Долгое нажатие работает и на iPhone
  const list = $("#privateChats");
  const sort = window.sortChatList;
  window.sortChatList = function () {
    list.querySelectorAll(".zsection").forEach((e) => e.remove());
    sort();
    const pinned = list.querySelectorAll(".pinned-chat");
    const title = (t) => { const d = document.createElement("div"); d.className = "zsection"; d.textContent = t; return d; };
    if (pinned.length) {
      list.prepend(title("📌 Закреплённые"));
      pinned[pinned.length - 1].after(title("Все чаты"));
    } else list.prepend(title("Удерживайте чат, чтобы закрепить его"));
  };
  let timer, held = false;
  list.addEventListener("touchstart", (e) => {
    held = false;
    const el = e.target.closest(".chatitem");
    if (el) timer = setTimeout(() => { held = true; el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); }, 550);
  }, { passive: true });
  ["touchend", "touchmove", "touchcancel"].forEach((n) => list.addEventListener(n, () => clearTimeout(timer), { passive: true }));
  list.addEventListener("click", (e) => { if (held) { e.stopPropagation(); e.preventDefault(); held = false; } }, true);
  // на Android браузер сам шлёт contextmenu — отменяем свой таймер, чтобы не закрепить и тут же открепить
  list.addEventListener("contextmenu", (e) => { if (e.isTrusted) { clearTimeout(timer); held = true; } });

  const icons = { features: ["fa-puzzle-piece", "#8b5cf6"], profile: ["fa-user", "#1677ff"], contacts: ["fa-address-book", "#22a559"], appearance: ["fa-palette", "#e8598b"], privacy: ["fa-lock", "#e8871e"], security: ["fa-shield-halved", "#0ea5a4"], account: ["fa-gear", "#64748b"], about: ["fa-circle-info", "#3b82f6"] };
  document.querySelectorAll(".settingscategory").forEach((c) => {
    const i = icons[c.dataset.cat], el = c.querySelector(".cathead-icon");
    if (i && el) { el.innerHTML = `<i class="fa-solid ${i[0]}"></i>`; el.style.background = i[1]; }
    c.classList.remove("open");
  });
  if (window.refreshChats) refreshChats().catch(() => {});
})();
// настройки: карточка профиля сверху, антиспам — отдельным пунктом
(function () {
  const wrap = document.querySelector(".settingsscroll"), block = document.getElementById("spStatus")?.parentElement;
  if (block) {
    const cat = document.createElement("div");
    cat.className = "settingscategory";
    cat.innerHTML = `<button type="button"><span class="cathead-icon" style="background:#1677ff"><i class="fa-solid fa-shield-virus"></i></span><span class="cathead-label">Защита и антиспам</span><i class="fa-solid fa-chevron-down"></i></button>`;
    cat.firstChild.onclick = () => { block.hidden = !block.hidden; };
    block.querySelector(".blocktitle").remove();
    block.hidden = true;
    cat.append(block);
    wrap.querySelector('[data-cat="security"]').before(cat);
  }
  const card = document.createElement("button");
  card.className = "zme";
  card.onclick = () => switchTab("profile");
  wrap.prepend(card);
  const fill = () => {
    if (typeof me === "undefined" || !me) return;
    card.innerHTML = `<div class="avatar">${avatarHtml(me)}</div><div><b>${esc(me.displayName || me.username)}</b><span>@${esc(me.username)}</span></div><i class="fa-solid fa-chevron-right"></i>`;
  };
  document.getElementById("bottomNav").addEventListener("click", fill);
  setTimeout(fill, 1500);
  const add = document.querySelector("#screenChats .story-add");
  if (add) add.insertAdjacentHTML("beforeend", "<small>Моя история</small>");
})();
