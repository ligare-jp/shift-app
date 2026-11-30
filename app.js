// ==============================================================
// シフト管理アプリ ロジック
// Firebase Firestore を使い、複数端末からデータを共有します。
// ==============================================================

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth,
  signInAnonymously,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore,
  collection,
  doc,
  setDoc,
  deleteDoc,
  updateDoc,
  addDoc,
  onSnapshot,
  getDocs,
  query,
  where,
  writeBatch
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

import { firebaseConfig, ADMIN_PIN } from "./firebase-config.js";

// --------------------------------------------------------------
// 初期設定チェック(まだ firebase-config.js を書き換えていない場合)
// --------------------------------------------------------------
const isConfigured = firebaseConfig.apiKey && !firebaseConfig.apiKey.startsWith("YOUR_");

if (!isConfigured) {
  document.querySelector("main").innerHTML = `
    <div class="setup-warning">
      <strong>初期設定が必要です。</strong><br>
      firebase-config.js の中身を、あなた自身の Firebase プロジェクトの設定値に
      書き換えてから、もう一度このページを開いてください。手順は README.md を
      ご覧ください。
    </div>`;
  throw new Error("firebase-config.js が未設定です");
}

// --------------------------------------------------------------
// Firebase 初期化
// --------------------------------------------------------------
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

const staffCol = collection(db, "staff");
const entriesCol = collection(db, "shiftEntries");
const submissionsCol = collection(db, "submissions");
const holidaysCol = collection(db, "holidays");

// --------------------------------------------------------------
// 状態
// --------------------------------------------------------------
const today = new Date();
let currentYear = today.getFullYear();
let currentMonth = today.getMonth(); // 0-11

let staffList = [];              // [{id, name}]
let monthEntries = [];           // このstate月のシフトエントリ一覧
let unsubEntries = null;

let mySubmission = null;         // 自分の当月分の提出状況
let unsubMySubmission = null;
let monthSubmissions = [];       // 管理者用: この月の全員の提出状況
let unsubMonthSubmissions = null;

let holidayDates = new Map();    // 休館日: date文字列 -> ラベル
let unsubHolidays = null;

let selectedStaffId = localStorage.getItem("shiftapp_staffId") || "";
let isAdminUnlocked = sessionStorage.getItem("shiftapp_admin") === "1";

const DOW = ["日", "月", "火", "水", "木", "金", "土"];

// --------------------------------------------------------------
// DOM 参照
// --------------------------------------------------------------
const tabsNav = document.getElementById("tabs");
const staffSelect = document.getElementById("staffSelect");

const monthLabelStaff = document.getElementById("monthLabelStaff");
const monthLabelAdmin = document.getElementById("monthLabelAdmin");
const calendarStaff = document.getElementById("calendarStaff");
const calendarAdmin = document.getElementById("calendarAdmin");

const addStaffForm = document.getElementById("addStaffForm");
const newStaffNameInput = document.getElementById("newStaffName");
const newStaffShortNameInput = document.getElementById("newStaffShortName");
const staffListEl = document.getElementById("staffList");

const modalOverlay = document.getElementById("modalOverlay");
const modalDate = document.getElementById("modalDate");
const modalBody = document.getElementById("modalBody");
const modalClose = document.getElementById("modalClose");
const modalSave = document.getElementById("modalSave");
const modalActions = document.getElementById("modalActions");

const confirmedNotice = document.getElementById("confirmedNotice");
const confirmedList = document.getElementById("confirmedList");
const confirmedCount = document.getElementById("confirmedCount");

const submitShiftBtn = document.getElementById("submitShiftBtn");
const submitStatusText = document.getElementById("submitStatusText");
const submissionStatusList = document.getElementById("submissionStatusList");

const toastEl = document.getElementById("toast");

let modalDateStr = null;
let modalMode = null; // "staff" or "admin"

// am / pm / both(AMとPMの両方) が現在の出勤可能の区分。
// avail / unavail / maybe は過去に保存されたデータ用に残している。
const STATUS_SYMBOL = { am: "AM", pm: "PM", both: "AM・PM", avail: "○", unavail: "×", maybe: "△" };
// 管理者カレンダーの小さいバッジ用(名前と並べるので短くする)
const STATUS_SYMBOL_SHORT = { am: "AM", pm: "PM", both: "終日", avail: "○", unavail: "×", maybe: "△" };
const STATUS_LABEL = { am: "AM出勤可能", pm: "PM出勤可能", both: "AM・PM出勤可能", avail: "出勤可能", unavail: "出勤不可", maybe: "時間相談" };

// 勤務時間のプリセット(基本の2パターン)。それ以外は「その他」で自由入力する。
const TIME_PRESETS = ["08:30-14:00", "14:45-20:00"];

function statusSymbol(status) { return STATUS_SYMBOL[status] || ""; }
function statusLabel(status) { return STATUS_LABEL[status] || "未回答"; }
function statusSymbolShort(status) { return STATUS_SYMBOL_SHORT[status] || ""; }
// am / pm / both は出勤可能と同じ見た目(status-avail)にそろえる
function statusClass(status) {
  if (!status) return "";
  return (status === "am" || status === "pm" || status === "both") ? "status-avail" : `status-${status}`;
}

// --------------------------------------------------------------
// ユーティリティ
// --------------------------------------------------------------
function pad2(n) { return String(n).padStart(2, "0"); }

function formatDate(y, m, d) {
  return `${y}-${pad2(m + 1)}-${pad2(d)}`;
}

function monthRange(y, m) {
  const start = formatDate(y, m, 1);
  const lastDay = new Date(y, m + 1, 0).getDate();
  const end = formatDate(y, m, lastDay);
  return { start, end, lastDay };
}

function yearMonthStr() {
  return `${currentYear}-${pad2(currentMonth + 1)}`;
}

function formatSubmittedAt(ts) {
  if (!ts) return "";
  const dt = new Date(ts);
  return dt.toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toastEl.classList.add("hidden"), 2200);
}

function shortTime(t) {
  if (!t) return "?";
  return t.replace(/^0/, "");
}

function staffNameById(id) {
  const s = staffList.find(s => s.id === id);
  return s ? s.name : "(不明)";
}

// カレンダーのバッジに使う短い表示名。登録時に指定されていればそれを使い、
// 未指定の場合は名前の先頭2文字にフォールバックする(1行に収めるため)。
function staffShortLabel(id) {
  const s = staffList.find(s => s.id === id);
  if (!s) return "(不明)";
  if (s.shortName) return s.shortName;
  return s.name.slice(0, 2);
}

function noteIconSvg(size) {
  return `<svg class="note-icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>`;
}

// --------------------------------------------------------------
// タブ切り替え(管理者用タブはPINで保護。スタッフ管理も管理者用タブ内にあるため
// 同じ保護がかかる)
// --------------------------------------------------------------
tabsNav.addEventListener("click", (e) => {
  const btn = e.target.closest(".tab-btn");
  if (!btn) return;
  const tab = btn.dataset.tab;

  if (tab === "admin" && !isAdminUnlocked) {
    const pin = window.prompt("管理者の暗証番号(PIN)を入力してください");
    if (pin === null) return;
    if (pin !== ADMIN_PIN) {
      showToast("暗証番号が違います");
      return;
    }
    isAdminUnlocked = true;
    sessionStorage.setItem("shiftapp_admin", "1");
  }

  document.querySelectorAll(".tab-btn").forEach(b => b.classList.toggle("active", b === btn));
  document.querySelectorAll(".tab-panel").forEach(p => p.classList.toggle("active", p.id === `tab-${tab}`));
});

// --------------------------------------------------------------
// 月ナビゲーション(スタッフ用・管理者用で共通の月を使う)
// --------------------------------------------------------------
function changeMonth(delta) {
  currentMonth += delta;
  if (currentMonth < 0) { currentMonth = 11; currentYear--; }
  if (currentMonth > 11) { currentMonth = 0; currentYear++; }
  subscribeMonthEntries();
  subscribeMySubmission();
  subscribeMonthSubmissions();
  subscribeMonthHolidays();
  renderAll();
}

document.getElementById("prevMonthStaff").addEventListener("click", () => changeMonth(-1));
document.getElementById("nextMonthStaff").addEventListener("click", () => changeMonth(1));
document.getElementById("prevMonthAdmin").addEventListener("click", () => changeMonth(-1));
document.getElementById("nextMonthAdmin").addEventListener("click", () => changeMonth(1));

// --------------------------------------------------------------
// スタッフ選択(スタッフ用タブ)
// --------------------------------------------------------------
staffSelect.addEventListener("change", () => {
  selectedStaffId = staffSelect.value;
  localStorage.setItem("shiftapp_staffId", selectedStaffId);
  renderStaffCalendar();
  subscribeMySubmission();
});

// --------------------------------------------------------------
// シフト提出ボタン(スタッフ用タブ)
// --------------------------------------------------------------
submitShiftBtn.addEventListener("click", async () => {
  if (!selectedStaffId) {
    showToast("先に名前を選択してください");
    return;
  }
  const ym = yearMonthStr();
  const docId = `${selectedStaffId}__${ym}`;
  await setDoc(doc(db, "submissions", docId), {
    staffId: selectedStaffId,
    staffName: staffNameById(selectedStaffId),
    yearMonth: ym,
    submittedAt: Date.now()
  }, { merge: true });
  showToast("提出しました");
});

function subscribeMySubmission() {
  if (unsubMySubmission) unsubMySubmission();
  mySubmission = null;
  renderSubmitButton();
  if (!selectedStaffId) return;
  const ym = yearMonthStr();
  const q = query(submissionsCol, where("staffId", "==", selectedStaffId), where("yearMonth", "==", ym));
  unsubMySubmission = onSnapshot(q, (snap) => {
    mySubmission = snap.empty ? null : snap.docs[0].data();
    renderSubmitButton();
  });
}

function renderSubmitButton() {
  if (!selectedStaffId) {
    submitShiftBtn.textContent = "この月のシフト希望を提出する";
    submitShiftBtn.classList.remove("submitted");
    submitStatusText.textContent = "";
    return;
  }
  if (mySubmission) {
    submitShiftBtn.textContent = "この月のシフト希望を再提出する";
    submitShiftBtn.classList.add("submitted");
    submitStatusText.textContent = `提出済み(${formatSubmittedAt(mySubmission.submittedAt)})`;
  } else {
    submitShiftBtn.textContent = "この月のシフト希望を提出する";
    submitShiftBtn.classList.remove("submitted");
    submitStatusText.textContent = "まだ提出されていません";
  }
}

function subscribeMonthSubmissions() {
  if (unsubMonthSubmissions) unsubMonthSubmissions();
  const ym = yearMonthStr();
  const q = query(submissionsCol, where("yearMonth", "==", ym));
  unsubMonthSubmissions = onSnapshot(q, (snap) => {
    monthSubmissions = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    renderSubmissionStatusList();
  });
}

function renderSubmissionStatusList() {
  if (staffList.length === 0) {
    submissionStatusList.innerHTML = `<li style="border:none;color:var(--muted);">まだスタッフが登録されていません。</li>`;
    return;
  }
  submissionStatusList.innerHTML = staffList.map(s => {
    const sub = monthSubmissions.find(x => x.staffId === s.id);
    const badge = sub
      ? `<span class="submission-badge done">提出済み ${escapeHtml(formatSubmittedAt(sub.submittedAt))}</span>`
      : `<span class="submission-badge pending">未提出</span>`;
    return `
      <li class="submission-status-item">
        <span>${escapeHtml(s.name)}</span>
        ${badge}
      </li>
    `;
  }).join("");
}

// --------------------------------------------------------------
// Firestore 購読: 表示中の月の休館日
// --------------------------------------------------------------
function subscribeMonthHolidays() {
  if (unsubHolidays) unsubHolidays();
  const { start, end } = monthRange(currentYear, currentMonth);
  const q = query(holidaysCol, where("date", ">=", start), where("date", "<=", end));
  unsubHolidays = onSnapshot(q, (snap) => {
    holidayDates = new Map(snap.docs.map(d => [d.id, d.data().label || "休館日"]));
    renderAll();
  });
}

// --------------------------------------------------------------
// スタッフ管理: 追加・削除(管理者用タブ内)
// --------------------------------------------------------------
addStaffForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = newStaffNameInput.value.trim();
  if (!name) return;
  const shortName = newStaffShortNameInput.value.trim();
  await addDoc(staffCol, { name, shortName: shortName || null, createdAt: Date.now() });
  newStaffNameInput.value = "";
  newStaffShortNameInput.value = "";
  showToast("スタッフを追加しました");
});

staffListEl.addEventListener("click", async (e) => {
  const editBtn = e.target.closest("button[data-edit]");
  if (editBtn) {
    const id = editBtn.dataset.edit;
    const s = staffList.find(x => x.id === id);
    if (!s) return;
    const newName = window.prompt("スタッフ名", s.name);
    if (newName === null) return;
    const trimmedName = newName.trim();
    if (!trimmedName) return;
    const newShort = window.prompt("カレンダー表示名(苗字など・空欄なら名前の先頭2文字を自動使用)", s.shortName || "");
    if (newShort === null) return;
    await updateDoc(doc(db, "staff", id), { name: trimmedName, shortName: newShort.trim() || null });
    showToast("スタッフ情報を更新しました");
    return;
  }

  const btn = e.target.closest("button[data-del]");
  if (!btn) return;
  const id = btn.dataset.del;
  const name = staffNameById(id);
  if (!window.confirm(`「${name}」を削除しますか?この人のシフト記録・提出履歴もすべて削除されます。`)) return;

  const [entriesSnap, submissionsSnap] = await Promise.all([
    getDocs(query(entriesCol, where("staffId", "==", id))),
    getDocs(query(submissionsCol, where("staffId", "==", id)))
  ]);

  const batch = writeBatch(db);
  entriesSnap.forEach(d => batch.delete(d.ref));
  submissionsSnap.forEach(d => batch.delete(d.ref));
  batch.delete(doc(db, "staff", id));
  await batch.commit();

  showToast("スタッフを削除しました");
});

// --------------------------------------------------------------
// 不明スタッフ(すでに削除済みのスタッフ)に紐づく孤立データの整理
// これより前にスタッフを削除した際に残ってしまった記録を、まとめて削除する
// --------------------------------------------------------------
const cleanupOrphansBtn = document.getElementById("cleanupOrphansBtn");
cleanupOrphansBtn.addEventListener("click", async () => {
  if (!window.confirm("スタッフ一覧に存在しない「不明」なシフトデータ・提出履歴をすべて削除します。よろしいですか?")) return;

  const validIds = new Set(staffList.map(s => s.id));
  const [entriesSnap, submissionsSnap] = await Promise.all([
    getDocs(entriesCol),
    getDocs(submissionsCol)
  ]);

  const toDelete = [];
  entriesSnap.forEach(d => { if (!validIds.has(d.data().staffId)) toDelete.push(d.ref); });
  submissionsSnap.forEach(d => { if (!validIds.has(d.data().staffId)) toDelete.push(d.ref); });

  if (toDelete.length === 0) {
    showToast("不明なデータはありませんでした");
    return;
  }

  for (let i = 0; i < toDelete.length; i += 450) {
    const batch = writeBatch(db);
    toDelete.slice(i, i + 450).forEach(ref => batch.delete(ref));
    await batch.commit();
  }

  showToast(`${toDelete.length}件の不明データを削除しました`);
});

// --------------------------------------------------------------
// Firestore 購読: スタッフ一覧
// --------------------------------------------------------------
onSnapshot(staffCol, (snap) => {
  staffList = snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  renderStaffSelect();
  renderStaffManageList();
  renderSubmissionStatusList();
  renderAll();
});

function renderStaffSelect() {
  const prev = selectedStaffId;
  staffSelect.innerHTML = `<option value="">選択してください</option>` +
    staffList.map(s => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("");
  if (staffList.some(s => s.id === prev)) {
    staffSelect.value = prev;
  } else {
    selectedStaffId = "";
  }
}

function renderStaffManageList() {
  if (staffList.length === 0) {
    staffListEl.innerHTML = `<li style="border:none;color:var(--muted);">まだスタッフが登録されていません。</li>`;
    return;
  }
  staffListEl.innerHTML = staffList.map(s => `
    <li>
      <span>${escapeHtml(s.name)}${s.shortName ? `<span style="color:var(--muted); font-size:12px;">(${escapeHtml(s.shortName)})</span>` : ""}</span>
      <span style="display:flex; gap:10px;">
        <button data-edit="${s.id}" style="color:var(--primary-text);">編集</button>
        <button data-del="${s.id}">削除</button>
      </span>
    </li>
  `).join("");
}

// --------------------------------------------------------------
// Firestore 購読: 表示中の月のシフトエントリ
// --------------------------------------------------------------
function subscribeMonthEntries() {
  if (unsubEntries) unsubEntries();
  const { start, end } = monthRange(currentYear, currentMonth);
  const q = query(entriesCol, where("date", ">=", start), where("date", "<=", end));
  unsubEntries = onSnapshot(q, (snap) => {
    monthEntries = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    renderAll();
  }, (err) => {
    console.error(err);
    showToast("データの取得に失敗しました");
  });
}

function entriesForDate(dateStr) {
  return monthEntries.filter(e => e.date === dateStr);
}

// --------------------------------------------------------------
// カレンダー描画(共通部分)
// --------------------------------------------------------------
function buildCalendarSkeleton(container) {
  container.innerHTML = "";
  DOW.forEach((d, i) => {
    const el = document.createElement("div");
    el.className = "cal-dow";
    if (i === 0) el.classList.add("cal-dow-sun");
    if (i === 6) el.classList.add("cal-dow-sat");
    el.textContent = d;
    container.appendChild(el);
  });
}

function weekdayClass(y, m, d) {
  const dow = new Date(y, m, d).getDay();
  if (dow === 0) return "cal-sun";
  if (dow === 6) return "cal-sat";
  return "";
}

// 日曜日は基本休館日として自動的に扱う。それ以外の休館日(祝日・お盆・年末年始など)は
// 管理者が個別に登録したものを holidayDates で判定する。
function isClosedDay(y, m, d, dateStr) {
  const dow = new Date(y, m, d).getDay();
  return dow === 0 || holidayDates.has(dateStr);
}

function renderAll() {
  const label = `${currentYear}年 ${currentMonth + 1}月`;
  monthLabelStaff.textContent = label;
  monthLabelAdmin.textContent = label;
  renderStaffCalendar();
  renderAdminCalendar();
}

function renderStaffCalendar() {
  buildCalendarSkeleton(calendarStaff);
  const firstDow = new Date(currentYear, currentMonth, 1).getDay();
  const { lastDay } = monthRange(currentYear, currentMonth);
  const todayStr = formatDate(today.getFullYear(), today.getMonth(), today.getDate());

  for (let i = 0; i < firstDow; i++) {
    calendarStaff.appendChild(emptyCell());
  }

  for (let d = 1; d <= lastDay; d++) {
    const dateStr = formatDate(currentYear, currentMonth, d);
    const dayEntries = entriesForDate(dateStr);
    const rawMine = selectedStaffId ? dayEntries.find(e => e.staffId === selectedStaffId) : null;
    // 管理者が「出勤なし」で確定した日は、スタッフ側には何も表示しない
    const mine = (rawMine && rawMine.declined) ? null : rawMine;

    const cell = document.createElement("div");
    cell.className = "cal-cell";
    const wd = weekdayClass(currentYear, currentMonth, d);
    if (wd) cell.classList.add(wd);
    const closed = isClosedDay(currentYear, currentMonth, d, dateStr);
    if (closed) cell.classList.add("holiday");
    if (dateStr === todayStr) cell.classList.add("today");
    if (mine && mine.status && !mine.assigned) cell.classList.add(statusClass(mine.status));
    if (selectedStaffId) {
      cell.classList.add("clickable");
      cell.addEventListener("click", () => openStaffStatusModal(dateStr));
    }

    const dateRow = document.createElement("div");
    dateRow.className = "cal-date-row";
    const dateEl = document.createElement("div");
    dateEl.className = "cal-date";
    dateEl.textContent = d;
    dateRow.appendChild(dateEl);
    if (closed) {
      const chip = document.createElement("span");
      chip.className = "cal-holiday-chip";
      chip.textContent = "休";
      dateRow.appendChild(chip);
    }
    cell.appendChild(dateRow);

    if (mine && mine.status && !mine.assigned) {
      const symbolEl = document.createElement("div");
      const sym = statusSymbol(mine.status);
      symbolEl.className = "cal-status-symbol" + (sym.length > 1 ? " text" : "");
      symbolEl.textContent = sym;
      cell.appendChild(symbolEl);
    }

    if (mine && mine.assigned) {
      // アサイン済みの場合は、実際の出勤時間を表示する。
      // 画面が狭い(スマホ)場合は開始時刻のみ、広い(PCなど)場合は開始〜終了を表示する。
      const hasTime = mine.startTime || mine.endTime;
      const shortLabel = mine.startTime
        ? `${shortTime(mine.startTime)}-`
        : (mine.endTime ? shortTime(mine.endTime) : "確定");
      const fullLabel = hasTime
        ? `${shortTime(mine.startTime)}-${shortTime(mine.endTime)}`
        : "確定";
      const badges = document.createElement("div");
      badges.className = "cal-badges";
      badges.innerHTML = `
        <span class="badge assigned time-badge time-badge-short">${escapeHtml(shortLabel)}</span>
        <span class="badge assigned time-badge time-badge-full">${escapeHtml(fullLabel)}</span>
      `;
      cell.appendChild(badges);
    }

    calendarStaff.appendChild(cell);
  }

  renderConfirmedNotice();
}

// --------------------------------------------------------------
// スタッフ用: 確定シフトのお知らせ
// --------------------------------------------------------------
function renderConfirmedNotice() {
  if (!selectedStaffId) {
    confirmedNotice.style.display = "none";
    return;
  }

  const mine = monthEntries
    .filter(e => e.staffId === selectedStaffId && e.assigned)
    .sort((a, b) => a.date.localeCompare(b.date));

  if (mine.length === 0) {
    confirmedNotice.style.display = "none";
    return;
  }

  confirmedCount.textContent = mine.length;
  confirmedList.innerHTML = mine.map(e => {
    const [y, m, d] = e.date.split("-").map(Number);
    const dow = DOW[new Date(y, m - 1, d).getDay()];
    const hasTime = e.startTime || e.endTime;
    const timeLabel = hasTime ? `${shortTime(e.startTime)}-${shortTime(e.endTime)}` : "確定";
    return `<li>${m}/${d}(${dow}) ${escapeHtml(timeLabel)}</li>`;
  }).join("");

  confirmedNotice.style.display = "block";
}

function renderAdminCalendar() {
  buildCalendarSkeleton(calendarAdmin);
  const firstDow = new Date(currentYear, currentMonth, 1).getDay();
  const { lastDay } = monthRange(currentYear, currentMonth);
  const todayStr = formatDate(today.getFullYear(), today.getMonth(), today.getDate());

  for (let i = 0; i < firstDow; i++) {
    calendarAdmin.appendChild(emptyCell());
  }

  for (let d = 1; d <= lastDay; d++) {
    const dateStr = formatDate(currentYear, currentMonth, d);
    const dayEntries = entriesForDate(dateStr).filter(e => e.status || e.assigned || e.declined);

    const cell = document.createElement("div");
    cell.className = "cal-cell clickable";
    const wd = weekdayClass(currentYear, currentMonth, d);
    if (wd) cell.classList.add(wd);
    const closed = isClosedDay(currentYear, currentMonth, d, dateStr);
    if (closed) cell.classList.add("holiday");
    if (dateStr === todayStr) cell.classList.add("today");
    cell.addEventListener("click", () => openDayModal(dateStr));

    const dateRow = document.createElement("div");
    dateRow.className = "cal-date-row";
    const dateEl = document.createElement("div");
    dateEl.className = "cal-date";
    dateEl.textContent = d;
    dateRow.appendChild(dateEl);
    if (closed) {
      const chip = document.createElement("span");
      chip.className = "cal-holiday-chip";
      chip.textContent = "休";
      dateRow.appendChild(chip);
    }
    cell.appendChild(dateRow);

    if (dayEntries.length > 0) {
      const badges = document.createElement("div");
      badges.className = "cal-badges";
      badges.innerHTML = dayEntries.slice(0, 4).map(e => {
        const short = staffShortLabel(e.staffId);
        const cls = e.declined ? "declined" : (e.assigned ? "assigned" : statusClass(e.status));
        // アサイン確定は✓、まだ希望段階のものは○/△のままにして見分けやすくする
        const symbol = e.declined ? "" : (e.assigned ? "✓" : statusSymbolShort(e.status));
        const noteCls = e.note ? "has-note" : "";
        const noteIcon = e.note ? noteIconSvg(9) : "";
        return `<span class="badge ${cls} ${noteCls}">${symbol}${escapeHtml(short)}${noteIcon}</span>`;
      }).join("");
      cell.appendChild(badges);
    }

    calendarAdmin.appendChild(cell);
  }
}

function emptyCell() {
  const el = document.createElement("div");
  el.className = "cal-cell empty";
  return el;
}

// --------------------------------------------------------------
// スタッフ用: ○/×/△ の選択モーダル
// --------------------------------------------------------------
function openStaffStatusModal(dateStr) {
  if (!selectedStaffId) return;
  modalMode = "staff";
  modalDateStr = dateStr;
  const [y, m, d] = dateStr.split("-").map(Number);
  modalDate.textContent = `${y}年${m}月${d}日`;

  const existing = monthEntries.find(e => e.id === `${selectedStaffId}__${dateStr}`);
  const currentStatus = existing ? existing.status : null;
  const currentNote = existing ? (existing.note || "") : "";
  // 旧データの「avail(出勤可能)」はAM・PM両方可能として扱う
  const amOn = currentStatus === "am" || currentStatus === "both" || currentStatus === "avail";
  const pmOn = currentStatus === "pm" || currentStatus === "both" || currentStatus === "avail";

  if (existing && existing.assigned) {
    // アサイン確定済みの日は、希望の入力ではなく勤務時間を表示する
    const hasTime = existing.startTime || existing.endTime;
    const timeText = hasTime ? `${shortTime(existing.startTime)}-${shortTime(existing.endTime)}` : "確定";
    modalBody.innerHTML = `
      <p class="assigned-time-display">${escapeHtml(timeText)}</p>
      ${currentNote ? `<div class="staff-note">${noteIconSvg(13)} ${escapeHtml(currentNote)}</div>` : ""}
      <p class="hint">この日の勤務時間はアサイン(確定)済みです。</p>
    `;
    modalActions.classList.add("hidden");
  } else {
    modalBody.innerHTML = `
      <p class="status-choice-hint">出勤できる時間帯をタップして選んでください(両方も選べます)</p>
      <div class="status-choice-grid">
        <button type="button" class="status-choice-btn ${amOn ? "active" : ""}" data-slot="am">
          <span class="slot-check"></span>
          <span class="slot-name">AM</span>
          <span class="slot-sub">午前 出勤可能</span>
        </button>
        <button type="button" class="status-choice-btn ${pmOn ? "active" : ""}" data-slot="pm">
          <span class="slot-check"></span>
          <span class="slot-name">PM</span>
          <span class="slot-sub">午後 出勤可能</span>
        </button>
      </div>
      <label class="note-label">
        希望の時間帯や伝えたいこと(任意)
        <textarea id="staffNoteInput" class="note-textarea" placeholder="例: 15時以降なら出勤できます / 〇〇の予定があるので相談したいです">${escapeHtml(currentNote)}</textarea>
      </label>
      ${(currentStatus || currentNote) ? `<button type="button" class="clear-status-btn" id="clearStatusBtn">選択を取り消す</button>` : ""}
    `;

    modalBody.querySelectorAll(".status-choice-btn").forEach(btn => {
      // AM・PMは独立したON/OFF(両方ONも可)
      btn.addEventListener("click", () => {
        btn.classList.toggle("active");
      });
    });

    const clearBtn = document.getElementById("clearStatusBtn");
    if (clearBtn) clearBtn.addEventListener("click", () => setMyStatus(dateStr, null, ""));

    modalActions.classList.remove("hidden");
  }

  modalOverlay.classList.remove("hidden");
}

async function setMyStatus(dateStr, status, note) {
  if (!selectedStaffId) return;
  const docId = `${selectedStaffId}__${dateStr}`;
  const existing = monthEntries.find(e => e.id === docId);
  const ref = doc(db, "shiftEntries", docId);
  const noteVal = (note || "").trim();

  if (!status && !noteVal) {
    if (existing && existing.assigned) {
      if (!window.confirm("この日はすでにアサイン(確定)されています。選択を取り消しますか?")) return;
      await setDoc(ref, { ...existing, status: null, note: "" }, { merge: true });
    } else if (existing) {
      await deleteDoc(ref);
    }
  } else {
    if (existing && existing.assigned && status === "unavail") {
      if (!window.confirm("この日はすでにアサイン(確定)されています。「出勤不可」に変更しますか?")) return;
    }
    await setDoc(ref, {
      staffId: selectedStaffId,
      staffName: staffNameById(selectedStaffId),
      date: dateStr,
      status: status || null,
      note: noteVal,
      assigned: existing ? !!existing.assigned : false,
      // あらためて希望を出した場合は、管理者の「見送り」判断をリセットする
      declined: false,
      startTime: existing ? (existing.startTime || "") : "",
      endTime: existing ? (existing.endTime || "") : ""
    }, { merge: true });
  }

  closeModal();
  showToast("保存しました");
}

// --------------------------------------------------------------
// 管理者用: 日付詳細モーダル
// --------------------------------------------------------------
function openDayModal(dateStr) {
  modalMode = "admin";
  modalDateStr = dateStr;
  const [y, m, d] = dateStr.split("-").map(Number);
  modalDate.textContent = `${y}年${m}月${d}日 のシフト`;

  const isSunday = new Date(y, m - 1, d).getDay() === 0;
  const isHoliday = holidayDates.has(dateStr);
  const holidayToggleHtml = isSunday
    ? `<div class="holiday-toggle">日曜日のため、この日は自動的に休館日として表示されます。</div>`
    : `
      <label class="holiday-toggle">
        <input type="checkbox" id="holidayCheck" ${isHoliday ? "checked" : ""}>
        この日を休館日にする(カレンダーに赤色で表示されます)
      </label>
    `;

  if (staffList.length === 0) {
    modalBody.innerHTML = holidayToggleHtml + `<p style="color:var(--muted);">スタッフが登録されていません。下の「スタッフの追加・削除」から登録してください。</p>`;
  } else {
    const dayEntries = entriesForDate(dateStr);
    modalBody.innerHTML = holidayToggleHtml + staffList.map(s => {
      const e = dayEntries.find(en => en.staffId === s.id);
      const status = e ? e.status : null;
      const assigned = !!(e && e.assigned);
      const declined = !!(e && e.declined);
      const start = (e && e.startTime) || "";
      const end = (e && e.endTime) || "";
      const note = (e && e.note) || "";
      const timeKey = (start && end) ? `${start}-${end}` : "";
      const isPreset = TIME_PRESETS.includes(timeKey);
      const presetValue = isPreset ? timeKey : (start || end ? "custom" : TIME_PRESETS[0]);
      const requestStatusCls = assigned ? "is-assigned" : (status ? "is-pending" : "");
      return `
        <div class="modal-row ${assigned ? "assign-on" : ""}" data-staff="${s.id}">
          <div class="row-top">
            <span class="staff-name">${escapeHtml(s.name)}</span>
            <label class="request-status ${requestStatusCls}" data-has-status="${status ? "1" : "0"}">${statusSymbol(status)} ${statusLabel(status)}</label>
          </div>
          <div class="row-controls">
            <label class="control-check">
              <input type="checkbox" class="assign-check" ${assigned ? "checked" : ""}>
              アサイン
            </label>
            <label class="control-check">
              <input type="checkbox" class="decline-check" ${declined ? "checked" : ""}>
              見送り(出勤なし)
            </label>
          </div>
          <div class="time-inputs">
            <select class="time-preset">
              <option value="08:30-14:00" ${presetValue === "08:30-14:00" ? "selected" : ""}>8:30-14:00</option>
              <option value="14:45-20:00" ${presetValue === "14:45-20:00" ? "selected" : ""}>14:45-20:00</option>
              <option value="custom" ${presetValue === "custom" ? "selected" : ""}>その他(時間を指定)</option>
            </select>
            <span class="custom-time-inputs ${presetValue === "custom" ? "show" : ""}">
              <input type="time" class="start-time" value="${start}">
              〜
              <input type="time" class="end-time" value="${end}">
            </span>
          </div>
          ${note ? `<div class="staff-note">${noteIconSvg(13)} ${escapeHtml(note)}</div>` : ""}
        </div>
      `;
    }).join("");

    modalBody.querySelectorAll(".assign-check").forEach(cb => {
      cb.addEventListener("change", (e) => {
        const row = e.target.closest(".modal-row");
        row.classList.toggle("assign-on", e.target.checked);

        const label = row.querySelector(".request-status");
        if (label) {
          const hasStatus = label.dataset.hasStatus === "1";
          label.classList.remove("is-assigned", "is-pending");
          if (e.target.checked) {
            label.classList.add("is-assigned");
          } else if (hasStatus) {
            label.classList.add("is-pending");
          }
        }

        if (e.target.checked) {
          row.querySelector(".decline-check").checked = false;
        }
      });
    });

    modalBody.querySelectorAll(".decline-check").forEach(cb => {
      cb.addEventListener("change", (e) => {
        const row = e.target.closest(".modal-row");
        if (e.target.checked) {
          const assignCb = row.querySelector(".assign-check");
          assignCb.checked = false;
          row.classList.remove("assign-on");
        }
      });
    });

    modalBody.querySelectorAll(".time-preset").forEach(sel => {
      sel.addEventListener("change", (e) => {
        const row = e.target.closest(".modal-row");
        row.querySelector(".custom-time-inputs").classList.toggle("show", e.target.value === "custom");
      });
    });
  }

  modalActions.classList.remove("hidden");
  modalOverlay.classList.remove("hidden");
}

function closeModal() {
  modalOverlay.classList.add("hidden");
  modalDateStr = null;
  modalMode = null;
}

modalClose.addEventListener("click", closeModal);
modalOverlay.addEventListener("click", (e) => {
  if (e.target === modalOverlay) closeModal();
});

modalSave.addEventListener("click", async () => {
  if (!modalDateStr) return;

  if (modalMode === "staff") {
    const amActive = !!modalBody.querySelector('.status-choice-btn.active[data-slot="am"]');
    const pmActive = !!modalBody.querySelector('.status-choice-btn.active[data-slot="pm"]');
    const status = (amActive && pmActive) ? "both" : (amActive ? "am" : (pmActive ? "pm" : null));
    const noteInput = document.getElementById("staffNoteInput");
    const note = noteInput ? noteInput.value : "";
    await setMyStatus(modalDateStr, status, note);
    return;
  }

  if (modalMode !== "admin") return;
  const rows = modalBody.querySelectorAll(".modal-row");
  const batch = writeBatch(db);
  const dateStr = modalDateStr;

  const holidayCheck = document.getElementById("holidayCheck");
  if (holidayCheck) {
    const holidayRef = doc(db, "holidays", dateStr);
    if (holidayCheck.checked) {
      batch.set(holidayRef, { date: dateStr, label: "休館日" }, { merge: true });
    } else if (holidayDates.has(dateStr)) {
      batch.delete(holidayRef);
    }
  }

  rows.forEach(row => {
    const staffId = row.dataset.staff;
    const assigned = row.querySelector(".assign-check").checked;
    const declined = row.querySelector(".decline-check").checked;
    const presetValue = row.querySelector(".time-preset").value;
    let startTime, endTime;
    if (presetValue === "custom") {
      startTime = row.querySelector(".start-time").value;
      endTime = row.querySelector(".end-time").value;
    } else {
      [startTime, endTime] = presetValue.split("-");
    }
    const existing = entriesForDate(dateStr).find(en => en.staffId === staffId);
    const status = existing ? existing.status : null;
    const note = existing ? (existing.note || "") : "";
    const docId = `${staffId}__${dateStr}`;
    const ref = doc(db, "shiftEntries", docId);

    if (!assigned && !declined && !status && !note) {
      if (existing) batch.delete(ref);
      return;
    }

    batch.set(ref, {
      staffId,
      staffName: staffNameById(staffId),
      date: dateStr,
      status: status || null,
      note,
      assigned,
      declined,
      startTime: assigned ? startTime : "",
      endTime: assigned ? endTime : ""
    }, { merge: false });
  });

  await batch.commit();
  showToast("保存しました");
  closeModal();
});

// --------------------------------------------------------------
// XSS対策の簡易エスケープ
// --------------------------------------------------------------
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// --------------------------------------------------------------
// 認証(匿名サインイン)してから開始
// --------------------------------------------------------------
onAuthStateChanged(auth, (user) => {
  if (user) {
    subscribeMonthEntries();
    subscribeMySubmission();
    subscribeMonthSubmissions();
    subscribeMonthHolidays();
    renderAll();
  }
});

signInAnonymously(auth).catch((err) => {
  console.error(err);
  showToast("認証に失敗しました。Firebaseの設定(匿名認証の有効化)を確認してください。");
});
