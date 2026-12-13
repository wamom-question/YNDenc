window.addEventListener("error", (e) => {
  const el = document.getElementById("error");
  if (el) { el.textContent = "JSエラー: " + e.message; el.hidden = false; }
});
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const { getCurrentWebview } = window.__TAURI__.webview;

const $ = (id) => document.getElementById(id);
const AUDIO_EXT = ["wav", "flac", "aac", "mp3", "m4a", "ogg", "opus", "aiff"];
const IMAGE_EXT = ["png", "jpg", "jpeg", "webp", "bmp"];
const TARGET_LABEL = { niconico: "ニコニコ", youtube: "Youtube", x: "Twitter" };

let level = "omakase";
let material = "auto";
let themeId = "yandere";
let themes = {};
let workbench = false;
let settingsOpen = false;
let screen = 1; // 1..7
let questionIndex = -1; // >=0 のとき質問画面を表示中
let questions = []; // {label, parent} の配列
let lastProbe = null;
let lastAssessment = null;
let lastOutput = null;
let running = false;

// ------------------------------------------------------------ 永続設定 ---
function saveSettings() {
  localStorage.setItem("yndenc-settings", JSON.stringify({
    level, themeId, workbench,
    outputDir: $("output-dir").value,
    sound: $("sound").checked,
    afterEnabled: $("after-enabled").checked,
    afterAction: $("after-action").value,
  }));
}
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem("yndenc-settings") || "{}");
    if (s.level) level = s.level;
    if (s.themeId) themeId = s.themeId;
    workbench = false;
    $("output-dir").value = s.outputDir || "";
    $("sound").checked = s.sound !== false;
    $("after-enabled").checked = !!s.afterEnabled;
    $("after-action").value = s.afterAction || "sleep";
  } catch (_) { /* 初回起動 */ }
}

// -------------------------------------------------------------- 共通UI ---
function log(line) {
  const el = $("log");
  el.textContent += line + "\n";
  el.scrollTop = el.scrollHeight;
}
function showError(msg) {
  const el = $("error");
  el.textContent = msg;
  el.hidden = !msg;
}
function ext(path) {
  return (path.split(".").pop() || "").toLowerCase();
}
function themeText(key, fallback) {
  return themes[themeId]?.messages?.[key] || fallback;
}
function themeMessage(key) {
  const msg = themes[themeId]?.messages?.[key] || "";
  if (msg) $("theme-message").textContent = msg;
  return msg;
}
function selectedTargets() {
  return [...document.querySelectorAll(".target-card.selected")].map((el) => el.dataset.target);
}

// -------------------------------------------------------- 画面遷移管理 ---
function render() {
  document.body.classList.toggle("workbench", workbench);
  document.body.classList.toggle("settings-open", settingsOpen);
  $("settings-toggle").textContent = settingsOpen ? "閉じる" : "設定";
  for (let i = 1; i <= 7; i++) $(`screen-${i}`).hidden = true;
  $("screen-questions").hidden = true;
  $("screen-settings").hidden = true;
  $("fields-source").hidden = !(workbench && screen === 5 && !settingsOpen);
  if (settingsOpen) {
    $("screen-settings").hidden = false;
    $("wizard-nav").hidden = true;
    return;
  }
  if (questionIndex >= 0) $("screen-questions").hidden = false;
  else $(`screen-${screen}`).hidden = false;
  $("wizard-nav").hidden = screen >= 6 && questionIndex < 0;
  $("wizard-back").disabled = screen === 1 && questionIndex < 0;
  $("wizard-next").disabled =
    (screen === 1 && questionIndex < 0 && !$("input-path").value.trim()) ||
    (screen === 4 && questionIndex < 0 && !selectedTargets().length);
}
function gotoScreen(n) {
  screen = n;
  questionIndex = -1;
  render();
}

// 質問画面: こだわり/詳細の項目を1つずつ出す
function buildQuestions() {
  restoreQuestions();
  questions = [];
  if (level === "omakase") return;
  const labels = [...$("kodawari-fields").querySelectorAll(":scope > label")];
  if (level === "detailed") {
    labels.push(...$("detailed-fields").querySelectorAll(":scope > label"));
  }
  questions = labels.map((label) => ({ label, parent: label.parentNode }));
}
function restoreQuestions() {
  for (const q of questions) q.parent.appendChild(q.label);
}
function showQuestion(index) {
  questionIndex = index;
  const slot = $("question-slot");
  slot.innerHTML = "";
  slot.appendChild(questions[index].label);
  $("question-title").textContent = "質問";
  $("question-progress").textContent = `${index + 1} / ${questions.length}`;
  render();
}

$("wizard-next").addEventListener("click", () => {
  showError("");
  if (questionIndex >= 0) {
    if (questionIndex + 1 < questions.length) showQuestion(questionIndex + 1);
    else { restoreQuestions(); gotoScreen(4); refreshTargetNotes(); }
    return;
  }
  if (screen === 1) {
    if (!$("input-path").value.trim()) { showError("まず素材をなげてください"); return; }
    gotoScreen(2);
  } else if (screen === 2) {
    gotoScreen(3);
  } else if (screen === 3) {
    buildQuestions();
    if (questions.length) showQuestion(0);
    else { gotoScreen(4); refreshTargetNotes(); }
  } else if (screen === 4) {
    if (!selectedTargets().length) { showError("投稿先を1つ以上選んでください"); return; }
    buildConfirm();
    gotoScreen(5);
  } else if (screen === 5) {
    startEncode();
  }
});
$("wizard-back").addEventListener("click", () => {
  showError("");
  if (questionIndex >= 0) {
    if (questionIndex > 0) showQuestion(questionIndex - 1);
    else { restoreQuestions(); gotoScreen(3); }
    return;
  }
  if (screen === 4 && questions.length) { showQuestion(questions.length - 1); return; }
  if (screen > 1) gotoScreen(screen - 1);
});
$("settings-toggle").addEventListener("click", () => {
  settingsOpen = !settingsOpen;
  render();
});

// ------------------------------------------------------------- settings ---
function numOrNull(id) {
  const v = $(id).value.trim();
  return v === "" ? null : Number(v);
}
function parseTimecode(s) {
  s = s.trim();
  if (!s) return null;
  const parts = s.split(":").map(Number);
  if (parts.some(Number.isNaN)) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}
function collectSettings() {
  const settings = {
    preset: "omakase", max_height: null, keep_original_resolution: false,
    post_target: "auto", target_fps: null, keep_60fps: true,
    crf: null, max_video_bitrate_kbps: null, audio_bitrate_kbps: null,
    unify_sample_rate_48k: false, two_pass: false, audio_offset_ms: 0,
    hardware: "none", hdr_tonemap: true, custom_args: [],
    material, mux_mode: "auto_mux", trim_start_secs: null, trim_end_secs: null,
    loudnorm: false, still_fit: "pad", gop_seconds: 5, b_frames: null,
    size_limit_mb: 6000,
  };
  if (level !== "omakase") {
    settings.preset = $("preset").value;
    settings.post_target = $("post-target").value;
    settings.max_height = numOrNull("max-height");
    settings.keep_60fps = $("keep-60").checked;
    settings.loudnorm = $("loudnorm").checked;
    settings.mux_mode = $("mux-mode").value;
    settings.still_fit = $("still-fit").value;
    settings.hardware = $("hardware").value;
  }
  if (level === "detailed") {
    settings.crf = numOrNull("crf");
    settings.max_video_bitrate_kbps = numOrNull("max-bitrate");
    settings.audio_bitrate_kbps = numOrNull("audio-kbps");
    settings.audio_offset_ms = Number($("offset-ms").value || 0);
    settings.trim_start_secs = parseTimecode($("trim-start").value);
    settings.trim_end_secs = parseTimecode($("trim-end").value);
    settings.two_pass = $("two-pass").checked;
    settings.keep_original_resolution = $("keep-resolution").checked;
    settings.custom_args = $("custom-args").value.trim().split(/\s+/).filter(Boolean);
  }
  return settings;
}
function applySettings(settings, targets, theme) {
  setMaterial(settings.material || "auto");
  if (targets?.length) {
    document.querySelectorAll(".target-card").forEach((el) =>
      el.classList.toggle("selected", targets.includes(el.dataset.target)));
  }
  if (theme) setTheme(theme);
  setLevel("detailed");
  $("preset").value = settings.preset || "omakase";
  $("post-target").value = settings.post_target || "auto";
  $("max-height").value = settings.max_height ?? "";
  $("keep-60").checked = settings.keep_60fps !== false;
  $("loudnorm").checked = !!settings.loudnorm;
  $("mux-mode").value = settings.mux_mode || "auto_mux";
  $("still-fit").value = settings.still_fit || "pad";
  $("hardware").value = settings.hardware || "none";
  $("crf").value = settings.crf ?? "";
  $("max-bitrate").value = settings.max_video_bitrate_kbps ?? "";
  $("audio-kbps").value = settings.audio_bitrate_kbps ?? "";
  $("offset-ms").value = settings.audio_offset_ms || 0;
  $("two-pass").checked = !!settings.two_pass;
  $("keep-resolution").checked = !!settings.keep_original_resolution;
  $("custom-args").value = (settings.custom_args || []).join(" ");
  refreshAssessment();
  buildConfirm();
}
function setMaterial(value) {
  material = value;
  document.querySelectorAll("#material .option-button").forEach((b) =>
    b.classList.toggle("active", b.dataset.material === value));
}
function setLevel(value) {
  level = value;
  document.querySelectorAll("#level .option-button").forEach((b) =>
    b.classList.toggle("active", b.dataset.level === value));
  saveSettings();
  refreshAssessment();
}
function setTheme(id) {
  themeId = id;
  document.querySelectorAll("#theme button").forEach((b) =>
    b.classList.toggle("active", b.dataset.theme === id));
  saveSettings();
  themeMessage(running ? "encoding" : "idle_ready");
  if (screen === 4) refreshTargetNotes();
}
document.querySelectorAll("#theme button").forEach((btn) =>
  btn.addEventListener("click", () => setTheme(btn.dataset.theme)));
document.querySelectorAll("#material .option-button").forEach((btn) =>
  btn.addEventListener("click", () => setMaterial(btn.dataset.material)));
document.querySelectorAll("#level .option-button").forEach((btn) =>
  btn.addEventListener("click", () => setLevel(btn.dataset.level)));
document.querySelectorAll(".target-card").forEach((card) =>
  card.addEventListener("click", () => {
    card.classList.toggle("selected");
    refreshTargetNotes();
  }));
["output-dir", "sound", "after-enabled", "after-action"].forEach((id) =>
  $(id).addEventListener("change", saveSettings));
$("open-output-dir").addEventListener("click", () => {
  const dir = $("output-dir").value.trim();
  if (dir) invoke("open_path", { path: dir });
  else showError("書き出し先が未指定です（素材と同じフォルダに出力します）");
});

$("manual-toggle").addEventListener("click", () => {
  const fields = $("manual-fields");
  fields.hidden = !fields.hidden;
  $("manual-toggle").textContent = (fields.hidden ? "▶" : "▼") + " パスを直接入力";
});
$("advanced-toggle").addEventListener("click", () => {
  const block = $("advanced-block");
  block.hidden = !block.hidden;
  $("advanced-toggle").textContent = (block.hidden ? "▶" : "▼") + " マイプリセット・ログ";
});
$("log-toggle").addEventListener("click", () => {
  const logEl = $("log");
  logEl.hidden = !logEl.hidden;
  $("log-toggle").textContent = (logEl.hidden ? "▶" : "▼") + " ログ";
});

// ------------------------------------------------------------ input info ---
async function describeInput() {
  const path = $("input-path").value.trim();
  const info = $("input-info");
  if (!path) { info.textContent = "素材がまだありません"; return; }
  themeMessage("analyzing");
  try {
    const p = await invoke("probe", { path });
    lastProbe = p;
    const isImage = IMAGE_EXT.includes(ext(path));
    $("input-icon").src = isImage ? "assets/icon-image-audio.png" : "assets/icon-video.png";
    info.textContent = isImage
      ? `静止画 ${p.width}x${p.height}\n音声と合わせて楽曲動画にします`
      : `${p.width}x${p.height} / ${p.fps.toFixed(3)}fps${p.is_vfr ? " (VFR→CFR化)" : ""}\n${p.duration_secs.toFixed(1)}秒 / ${p.video_codec}` +
        (p.has_audio
          ? `\n音声: ${p.audio_codec} ${p.audio_sample_rate}Hz ${p.audio_channels}ch`
          : "\n音声: なし");
  } catch (e) {
    lastProbe = null;
    info.textContent = `解析できません: ${e}`;
  }
  const audio = $("audio-path").value.trim();
  $("audio-row").hidden = !audio;
  if (audio) $("audio-info").textContent = audio.split(/[\\/]/).pop();
}
async function refreshAssessment() {
  const input = $("input-path").value.trim();
  if (!input) { lastAssessment = null; return; }
  try {
    lastAssessment = await invoke("assess", {
      request: {
        input,
        external_audio: $("audio-path").value.trim() || null,
        output: null, output_dir: null,
        settings: collectSettings(),
        targets: selectedTargets(),
      },
    });
  } catch (_) {
    lastAssessment = null;
  }
}
function acceptPaths(paths) {
  for (const path of paths) {
    if (AUDIO_EXT.includes(ext(path))) $("audio-path").value = path;
    else $("input-path").value = path;
  }
  describeInput();
  refreshAssessment();
  if (!workbench && !running) gotoScreen(2);
}
getCurrentWebview().onDragDropEvent((event) => {
  const zone = $("drop-zone");
  if (event.payload.type === "over") zone.classList.add("over");
  else if (event.payload.type === "drop") {
    zone.classList.remove("over");
    acceptPaths(event.payload.paths);
  } else zone.classList.remove("over");
});
$("input-path").addEventListener("change", () => { describeInput(); refreshAssessment(); render(); });
$("input-path").addEventListener("input", render);
$("audio-path").addEventListener("change", () => { describeInput(); refreshAssessment(); });
document.querySelectorAll("#fields-source select, #fields-source input").forEach((el) =>
  el.addEventListener("change", refreshAssessment));

// ------------------------------------------------------- 投稿先の注意 ---
function refreshTargetNotes() {
  $("targets-title").textContent = themeText("targets_heading", "どこに投稿しますか？");
  const notes = [];
  const targets = selectedTargets();
  const duration = lastProbe?.duration_secs;
  if (targets.some((t) => t !== "niconico")) {
    notes.push(themeText("target_other", ""));
  }
  if (targets.includes("x") && duration != null && duration > 140) {
    notes.push(`<span class="warn">Twitter: ${Math.round(duration)}秒は無料アカウントの140秒制限を超えます（Premiumなら投稿可）。切り抜きも検討してください</span>`);
  }
  if (targets.length > 1) notes.push("複数選択中: まとめて出力します（_nico / _yt / _x）");
  $("target-notes").innerHTML = notes.filter(Boolean).join("\n");
  render();
}

// ------------------------------------------------------------ 確認画面 ---
function buildConfirm() {
  const s = collectSettings();
  const targets = selectedTargets();
  const materialLabel = { auto: "おまかせ", anime_mmd: "アニメ・MMD", live_game: "実写・ゲーム" }[material];
  const rows = [
    ["プリセット", s.preset === "omakase" ? "おまかせ" : s.preset],
    ["動画タイプ", materialLabel],
    ["投稿先", targets.map((t) => TARGET_LABEL[t]).join("、") || "未選択"],
    ["解像度", s.max_height ? `${s.max_height}pまで` : "自動"],
  ];
  if (level !== "omakase") {
    rows.push(["ニコニコ投稿区分", { auto: "自動判定", normal: "通常", short: "ショート化" }[s.post_target]]);
    rows.push(["60fps維持", s.keep_60fps ? "する" : "30fps化"]);
    rows.push(["ラウドネス調整", s.loudnorm ? "する" : "しない"]);
    rows.push(["無劣化MUX", { auto_mux: "自動", force_copy_video: "強制", force_reencode: "常に再エンコード" }[s.mux_mode]]);
  }
  if (s.trim_start_secs != null || s.trim_end_secs != null) {
    rows.push(["切り抜き", `${s.trim_start_secs ?? 0}秒 〜 ${s.trim_end_secs ?? "最後"}秒`]);
  }
  if ($("output-dir").value.trim()) rows.push(["書き出し先", $("output-dir").value.trim()]);
  $("confirm-left").innerHTML = rows
    .map(([k, v]) => `<div>${k}：${v}</div>`).join("");

  const a = lastAssessment;
  let right = "";
  if (a) {
    right += `<div>${a.output_width}x${a.output_height}</div>`;
    right += `<div>${a.output_fps} fps</div>`;
    const srKhz = a.output_sample_rate >= 1000
      ? `${a.output_sample_rate / 1000}kHz` : `${a.output_sample_rate}Hz`;
    const audioWhy = a.audio_tier_kbps >= 576
      ? "素材が高音質なので、サーバー高音質576kbps生成を狙います"
      : a.audio_tier_kbps >= 320
        ? "サーバー高音質320kbps生成を狙います"
        : "ニコニコ推奨の安定基準です";
    right += `<div>${a.output_audio_kbps} kbps</div>`;
    if (targets.includes("niconico")) {
      right += `<div class="audio-note">音声：AAC-LC / ${srKhz} / 2ch（${audioWhy}）</div>`;
    }
    const orient = a.output_width >= a.output_height ? "横動画" : "縦動画";
    const dur = lastProbe?.duration_secs;
    const durMemo = dur != null ? (dur <= 180 ? "・180秒以内" : "・180秒以上") : "";
    right += `<div class="memo"><img src="assets/icon-niconico.png" alt="" />${orient}${durMemo}` +
      (a.kind === "short" ? "（ショート）" : "") + "</div>";
    if (targets.includes("niconico")) {
      const kind = a.kind === "short" ? "ショート投稿できます" : "通常投稿になります";
      right += `<div class="assessment">ニコニコ投稿区分: ${kind}` +
        `\nサーバー生成: 映像 ${a.video_tiers.join("/")} ・ 音声 ${a.audio_tier_kbps}kbps`;
      for (const r of a.reasons) right += `\n- ${r}`;
      for (const w of a.warnings) right += `\n<span class="warn">警告: ${w}</span>`;
      right += "</div>";
    }
  } else {
    right = "<div>素材を解析すると出力予定が表示されます</div>";
  }
  const COMPAT = {
    niconico: "ニコニコ動画互換（H.264 High / AAC / 6GB上限基準）",
    youtube: "YouTube互換（高ビットレート・元解像度/60fps維持・320kbps AAC）",
    x: "X（Twitter）互換（1080p以下・軽量ビットレート・SNS上限準拠）",
  };
  if (targets.length) {
    right += `<div class="compat">${targets.length > 1 ? "一括生成：" : ""}` +
      targets.map((t) => `<span class="compat-badge">${COMPAT[t]}</span>`).join("") + "</div>";
  }
  if (targets.includes("niconico")) {
    right += `<button id="audio-spec-toggle" class="text-button">▶ 音質仕様の仕組み</button>` +
      `<div id="audio-spec" class="audio-spec" hidden>` +
      `ニコニコでは、投稿した音声の形式や周波数によってサーバー側で作られる音質が変わります。` +
      `88.2/96kHz以上で投稿すると高音質576kbps、256kbps以上（またはPCM/FLAC）で320kbps、` +
      `192kbps以上で192kbps、128kbps以上で128kbpsが生成され、64kbpsは常に作られます。` +
      `上位が生成されると同じ区分の下位（320/128kbps）は作られません。` +
      `やんでれんこは、素材が88.2/96kHz以上のときは自動で576kbpsを狙い、` +
      `それ以外は推奨の安定基準（48kHz・192kbps）にまとめます。` +
      `サーバー側の生成仕様は条件によって変わるため、配信音質を保証するものではありません。</div>`;
  }
  $("confirm-right").innerHTML = right;
  const specToggle = $("audio-spec-toggle");
  if (specToggle) specToggle.addEventListener("click", () => {
    const spec = $("audio-spec");
    spec.hidden = !spec.hidden;
    specToggle.textContent = (spec.hidden ? "▶" : "▼") + " 音質仕様の仕組み";
  });
  const showAdvanced = workbench || level !== "omakase";
  $("advanced-toggle").hidden = !showAdvanced;
  if (workbench) {
    $("advanced-block").hidden = false;
    $("advanced-toggle").textContent = "▼ マイプリセット・ログ";
  }
  else if (!showAdvanced) $("advanced-block").hidden = true;
}

// --------------------------------------------------------------- presets ---
async function refreshPresets() {
  try {
    const presets = await invoke("list_presets");
    const select = $("my-presets");
    select.innerHTML = '<option value="">（保存済みプリセット）</option>';
    for (const p of presets) {
      const opt = document.createElement("option");
      opt.value = p.name;
      opt.textContent = p.name;
      select.appendChild(opt);
    }
  } catch (e) { log(`プリセット一覧の取得に失敗: ${e}`); }
}
$("save-preset").addEventListener("click", async () => {
  const name = $("preset-name").value.trim();
  if (!name) { showError("プリセット名を入力してください"); return; }
  try {
    await invoke("save_preset", {
      preset: { name, targets: selectedTargets(), settings: collectSettings(), theme: themeId },
    });
    await refreshPresets();
    $("my-presets").value = name;
    log(`プリセット「${name}」を保存しました`);
  } catch (e) { showError(String(e)); }
});
$("load-preset").addEventListener("click", async () => {
  const name = $("my-presets").value;
  if (!name) return;
  const presets = await invoke("list_presets");
  const preset = presets.find((p) => p.name === name);
  if (preset) applySettings(preset.settings, preset.targets, preset.theme);
});
$("delete-preset").addEventListener("click", async () => {
  const name = $("my-presets").value;
  if (!name) return;
  await invoke("delete_preset", { name });
  await refreshPresets();
});

// ---------------------------------------------------------------- encode ---
function completionSound() {
  if (!$("sound").checked) return;
  try {
    const ctx = new AudioContext();
    const notes = themeId === "yandere" ? [880, 660, 990] : themeId === "tsundere" ? [660, 880] : [880];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.08, ctx.currentTime + i * 0.18);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.18 + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + i * 0.18);
      osc.stop(ctx.currentTime + i * 0.18 + 0.17);
    });
  } catch (_) { /* sound is optional */ }
}
async function startEncode() {
  const input = $("input-path").value.trim();
  if (!input) { showError("素材をなげるか、パスを入力してください"); gotoScreen(1); return; }
  const targets = selectedTargets();
  if (!targets.length) { showError("投稿先を1つ以上選んでください"); gotoScreen(4); return; }
  if ($("after-enabled").checked &&
      !confirm(`完了の60秒後にPCを${$("after-action").value === "sleep" ? "スリープ" : "シャットダウン"}します。よろしいですか？`)) return;
  running = true;
  showError("");
  gotoScreen(6);
  themeMessage(targets.length > 1 ? "multi_target_start" : "encoding");
  $("bar-fill").style.width = "0%";
  $("progress-text").textContent = "開始中…";
  $("results").innerHTML = "";
  try {
    await invoke("start_encode", {
      request: {
        input,
        external_audio: $("audio-path").value.trim() || null,
        output: $("output-path").value.trim() || null,
        output_dir: $("output-dir").value.trim() || null,
        settings: collectSettings(),
        targets,
      },
    });
  } catch (e) {
    running = false;
    showError(String(e));
    gotoScreen(5);
  }
}
$("start-workbench").addEventListener("click", () => { buildConfirm(); startEncode(); });
$("cancel").addEventListener("click", () => invoke("cancel_encode"));

listen("encode-progress", (event) => {
  const { percent, target, speed, eta_secs, pass } = event.payload;
  $("bar-fill").style.width = `${percent.toFixed(1)}%`;
  let text = "";
  if (eta_secs != null) {
    text += eta_secs >= 60 ? `残り約${Math.ceil(eta_secs / 60)}分：` : `残り約${Math.ceil(eta_secs)}秒：`;
  }
  text += `${Math.floor(percent)}%`;
  if (target) text = `[${target}] ` + text;
  if (pass) text += `（パス${pass}/2）`;
  if (speed) text += ` x${speed.toFixed(2)}`;
  $("progress-text").textContent = text;
});
listen("encode-log", (event) => log(event.payload));
listen("encode-target-done", (event) => {
  lastOutput = event.payload.output;
  log(`[${event.payload.target}] 完了: ${event.payload.output}`);
});
listen("encode-target-error", (event) => {
  log(`[${event.payload.target}] 失敗: ${event.payload.error}`);
});
listen("encode-all-done", async (event) => {
  running = false;
  const results = event.payload.results;
  const okCount = results.filter((r) => r.ok).length;
  themeMessage(okCount === results.length ? "encoding_done" : "error_recovered");
  $("results").innerHTML = results.map((r) =>
    `<li>${r.ok ? "OK" : "失敗"} [${r.target}] ${r.ok ? r.output : r.error}</li>`).join("");
  const firstOk = results.find((r) => r.ok);
  if (firstOk) lastOutput = firstOk.output;
  gotoScreen(7);
  completionSound();
  invoke("notify", { title: "YNDenc", body: `エンコード完了 (${okCount}/${results.length})` });
  if ($("after-enabled").checked && okCount > 0) {
    log(`60秒後に${$("after-action").value}します`);
    invoke("schedule_power_action", { action: $("after-action").value, delaySecs: 60 });
  }
});
listen("encode-cancelled", () => {
  running = false;
  themeMessage("cancelled");
  showError("キャンセルしました（不完全な出力は削除済み）");
  gotoScreen(5);
});

$("open-folder").addEventListener("click", () => {
  if (!lastOutput) return;
  const dir = lastOutput.replace(/[\\/][^\\/]*$/, "") || ".";
  invoke("open_path", { path: dir });
});
$("play").addEventListener("click", () => lastOutput && invoke("open_path", { path: lastOutput }));
$("again").addEventListener("click", () => { buildConfirm(); gotoScreen(5); });

// ------------------------------------------------------------------ init ---
(async () => {
  loadSettings();
  setMaterial(material);
  document.querySelectorAll("#level .option-button").forEach((b) =>
    b.classList.toggle("active", b.dataset.level === level));
  document.querySelectorAll("#theme button").forEach((b) =>
    b.classList.toggle("active", b.dataset.theme === themeId));
  render();
  try {
    const list = await invoke("themes");
    for (const t of list) themes[t.id] = t;
    themeMessage("idle_ready");
  } catch (_) { /* themes are decorative */ }
  refreshPresets();
  try {
    const b = await invoke("binaries");
    $("binary-status").textContent = b.ffmpeg && b.ffprobe
      ? ""
      : "ffmpeg / ffprobe が見つかりません。PATHに置くか、アプリと同じフォルダに配置してください";
  } catch (e) {
    $("binary-status").textContent = `確認に失敗: ${e}`;
  }
})();
