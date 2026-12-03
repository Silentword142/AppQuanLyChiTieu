// Bộ phân tích giao dịch AI cho Spendy:
// 1) Ưu tiên AI Offline 100% trên điện thoại: llama.cpp (JNI) + Qwen2.5-1.5B-Instruct (.gguf) tải ngoài + web/ocr.js cho ảnh.
// 2) Dự phòng (trên Web hoặc khi chưa tải model offline): Gemini API (nếu có key).
(function () {
  var MODELS = [
    { id: "gemini-3.1-flash-lite", label: "3.1 Flash-Lite", thinking: { thinkingLevel: "minimal" }, timeout: 60000 },
    { id: "gemini-3.5-flash-lite", label: "3.5 Flash-Lite", thinking: { thinkingLevel: "low" }, timeout: 60000 },
    { id: "gemini-3.8-flash", label: "3.8 Flash", thinking: { thinkingLevel: "medium" }, timeout: 240000 },
  ];
  var IMAGE_MODELS = [
    { id: "gemini-3.5-flash-lite", label: "3.5 Flash-Lite", thinking: { thinkingLevel: "medium" }, timeout: 90000 },
    { id: "gemini-3.8-flash", label: "3.8 Flash", thinking: { thinkingLevel: "medium" }, timeout: 90000 },
    { id: "gemini-3.1-flash-lite", label: "3.1 Flash-Lite", thinking: { thinkingLevel: "low" }, timeout: 90000 },
  ];
  var MODEL = MODELS[0].id;
  var BASE = "https://generativelanguage.googleapis.com/v1beta/models/";
  function blocked() { try { return JSON.parse(localStorage.getItem("vina_gem_blocked") || "{}"); } catch (e) { return {}; } }
  function block(id, ms) { try { var b = blocked(); b[id] = Date.now() + ms; localStorage.setItem("vina_gem_blocked", JSON.stringify(b)); } catch (e) {} }
  var lastModel = null;

  // ---------- Local AI (llama.cpp + Qwen2.5-1.5B-Instruct .gguf) ----------
  var localPending = {};
  var localSeq = 0;

  window.__onLocalAIResult = function (payload) {
    if (!payload || !payload.id) return;
    var cb = localPending[payload.id];
    if (!cb) return;
    delete localPending[payload.id];
    if (payload.error) {
      cb.reject(Object.assign(new Error(payload.error), { code: "local_ai" }));
    } else {
      cb.resolve(payload.text || "");
    }
  };

  function localSupported() {
    return !!(window.MaiBridge && window.MaiBridge.hasLocalAI && window.MaiBridge.hasLocalAI());
  }

  function localStatus() {
    if (!localSupported()) return { supported: false, downloaded: false, loaded: false, busy: false, downloading: false, progress: 0 };
    try {
      return JSON.parse(window.MaiBridge.localAIStatus() || "{}");
    } catch (e) {
      return { supported: true, downloaded: false };
    }
  }

  function isLocalReady() {
    var st = localStatus();
    return !!(st.supported && st.downloaded);
  }

  function callLocalAI(systemPrompt, userPrompt, maxTokens, timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (!isLocalReady()) {
        return reject(Object.assign(new Error("Chưa tải model AI offline"), { code: "no_key" }));
      }
      var id = "loc_" + (++localSeq) + "_" + Date.now();
      var timer = setTimeout(function () {
        if (localPending[id]) {
          delete localPending[id];
          reject(Object.assign(new Error("AI trên máy xử lý quá lâu"), { code: "timeout" }));
        }
      }, timeoutMs || 60000);
      localPending[id] = {
        resolve: function (txt) { clearTimeout(timer); resolve(txt); },
        reject: function (err) { clearTimeout(timer); reject(err); }
      };
      try {
        window.MaiBridge.runLocalAI(id, systemPrompt, userPrompt, maxTokens || 512);
      } catch (e) {
        clearTimeout(timer);
        delete localPending[id];
        reject(Object.assign(new Error(e.message || "Lỗi gọi llama.cpp"), { code: "local_ai" }));
      }
    });
  }

  function extractJsonArray(raw) {
    var s = String(raw || "").trim();
    // Bỏ markdown code fence nếu model sinh ra
    s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    try {
      var parsed = JSON.parse(s);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch (e) {}
    var a1 = s.indexOf("["), a2 = s.lastIndexOf("]");
    if (a1 !== -1 && a2 > a1) {
      try {
        var arr = JSON.parse(s.slice(a1, a2 + 1));
        if (Array.isArray(arr)) return arr;
      } catch (e2) {}
    }
    var o1 = s.indexOf("{"), o2 = s.lastIndexOf("}");
    if (o1 !== -1 && o2 > o1) {
      try {
        var obj = JSON.parse(s.slice(o1, o2 + 1));
        return [obj];
      } catch (e3) {}
    }
    throw Object.assign(new Error("AI trả về dữ liệu không đúng JSON"), { code: "parse" });
  }

  function normalizeItems(arr, defaultIdPrefix) {
    return (arr || []).map(function (g, idx) {
      if (!g || typeof g !== "object") return { id: (defaultIdPrefix || "x") + (idx + 1), is_transaction: false };
      if (!g.id) g.id = (defaultIdPrefix || "x") + (idx + 1);
      g.is_transaction = !!g.is_transaction;
      if (g.amount != null) {
        var n = typeof g.amount === "number" ? g.amount : parseInt(String(g.amount).replace(/[^\d-]/g, ""), 10);
        g.amount = isFinite(n) ? Math.abs(Math.round(n)) : 0;
      }
      if (g.type) {
        var tp = String(g.type).toUpperCase();
        g.type = tp === "INCOME" || tp === "THU" ? "INCOME" : "EXPENSE";
      }
      if (typeof g.confidence !== "number") g.confidence = g.is_transaction ? 0.85 : 0.9;
      return g;
    });
  }

  var LOCAL_SYSTEM = [
    "Bạn là bộ trích xuất giao dịch tài chính cho app chi tiêu Spendy tại Việt Nam.",
    "Chỉ trả về DUY NHẤT một mảng JSON hợp lệ (không giải thích thêm, không markdown).",
    "Mỗi phần tử gồm các trường:",
    "id (string), is_transaction (boolean: true chỉ khi tiền ĐÃ biến động vào/ra tài khoản/ví/thẻ; false với OTP, quảng cáo, nhắc nợ, thất bại, chat),",
    "amount (số nguyên VND, không lấy số dư), type ('EXPENSE' hoặc 'INCOME'),",
    "category (chọn đúng 1 tên trong danh sách hạng mục), account (tên tài khoản khớp hoặc ngân hàng/ví),",
    "note (ghi chú ngắn <= 60 ký tự), date ('YYYY-MM-DDTHH:mm'), confidence (0.0-1.0), reason (nếu is_transaction=false)."
  ].join("\n");

  function getKey() {
    try { var k = localStorage.getItem("vina_gemini_key"); if (k && k.trim()) return k.trim(); } catch (e) {}
    return (window.VINA_CONFIG && window.VINA_CONFIG.geminiKey) || "";
  }
  function hasKey() { return isLocalReady() || !!getKey(); }
  function isOfflineCapable() { return isLocalReady(); }
  function keySource() {
    if (isLocalReady()) return "local";
    try { if ((localStorage.getItem("vina_gemini_key") || "").trim()) return "custom"; } catch (e) {}
    return window.VINA_CONFIG && window.VINA_CONFIG.geminiKey ? "built-in" : "none";
  }

  var SCHEMA = {
    type: "ARRAY",
    items: {
      type: "OBJECT",
      properties: {
        id: { type: "STRING" },
        is_transaction: { type: "BOOLEAN", description: "true chỉ khi tiền ĐÃ thực sự biến động vào/ra một tài khoản, thẻ hoặc ví của người dùng" },
        amount: { type: "INTEGER", description: "số tiền VND của giao dịch (không phải số dư)" },
        amount_text: { type: "STRING", nullable: true, description: "chỉ với ảnh: chép NGUYÊN VĂN số tiền giao dịch đúng như in trong ảnh, kể cả dấu chấm/phẩy và đơn vị (ví dụ '-1.250.000 VND', '85,000đ')" },
        type: { type: "STRING", enum: ["INCOME", "EXPENSE"] },
        category: { type: "STRING", description: "đúng tên một hạng mục trong danh sách" },
        account: { type: "STRING", description: "tên tài khoản trong danh sách khớp với thông báo, hoặc tên ngân hàng/ví nếu không khớp" },
        account_tail: { type: "STRING", nullable: true, description: "4 số cuối tài khoản hoặc thẻ xuất hiện trong thông báo (nếu có)" },
        is_credit: { type: "BOOLEAN", description: "true nếu là giao dịch thẻ tín dụng / ghi nợ / credit" },
        note: { type: "STRING", description: "ghi chú ngắn: nơi chi / người chuyển / nội dung chuyển khoản, tối đa 80 ký tự" },
        date: { type: "STRING", description: "thời điểm giao dịch dạng YYYY-MM-DDTHH:mm (giờ Việt Nam)" },
        balance: { type: "INTEGER", nullable: true, description: "số dư, hạn mức khả dụng hoặc dư nợ sau giao dịch nếu thông báo có" },
        balance_kind: { type: "STRING", enum: ["balance", "available", "debt"], nullable: true, description: "balance = số dư TK/ví; available = hạn mức khả dụng thẻ; debt = dư nợ thẻ" },
        confidence: { type: "NUMBER", description: "0–1: mức chắc chắn đây LÀ giao dịch đã xảy ra, đúng số tiền (amount) và đúng chiều thu/chi (type)" },
        reason: { type: "STRING", description: "lý do ngắn nếu không phải giao dịch" },
      },
      required: ["id", "is_transaction"],
    },
  };

  var SYSTEM = [
    "Bạn là bộ phân tích thông báo và tự động ghi sổ của app quản lý chi tiêu Spendy tại Việt Nam.",
    "Thực hiện nghiêm ngặt 2 bước lọc:",
    "BƯỚC 1 — Lọc nguồn ứng dụng tài chính (với thông báo có app=...):",
    "- Chỉ nhận thông báo từ ứng dụng tài chính (ngân hàng, ngân hàng số, ví điện tử, tài chính tiêu dùng/thẻ tín dụng) hoặc tin nhắn SMS từ brandname ngân hàng/ví.",
    "- LOẠI NGAY (is_transaction=false) nếu app là ứng dụng chat/mạng xã hội (Zalo, Messenger, Telegram, WhatsApp, Viber...), email, sàn TMĐT/gọi xe (Shopee, Lazada, Grab báo đơn hàng/chuyến đi...), hoặc SMS từ số điện thoại cá nhân.",
    "- Ngoại lệ: giọng nói, ảnh chụp màn hình hoặc nội dung dán tay/chia sẻ (app=dán tay / share) vẫn phân tích bình thường.",
    "BƯỚC 2 — Lọc nội dung & tự động trích xuất giao dịch:",
    "- is_transaction=true CHỈ KHI tiền ĐÃ thực sự biến động vào/ra tài khoản, thẻ hoặc ví: biến động số dư (+/-, tăng/giảm, ghi có/ghi nợ), chuyển khoản đi/đến, thanh toán thẻ/POS/QR/ví thành công, nạp/rút tiền thành công, hoàn tiền/trả lãi/thu phí.",
    "- Nếu giao dịch dùng ngoại tệ (USD, EUR, JPY, SGD...) và thông báo chưa quy đổi sang VND thì ước lượng quy đổi sang số nguyên VND theo tỷ giá tham khảo hiện tại.",
    "- is_transaction=false với: mã OTP/xác thực, quảng cáo/khuyến mãi/voucher (kể cả ghi giảm 50k hay hoàn tiền lên đến...), nhắc nợ/chốt sao kê/hạn thanh toán chưa phát sinh trả tiền, hóa đơn tiền điện/nước mới báo cước chưa trả, giao dịch thất bại/đã hủy/đang chờ xử lý, cảnh báo đăng nhập/đổi mật khẩu.",
    "- type: INCOME nếu tiền vào tài khoản/ví (nhận CK, hoàn tiền, lãi, nạp vào ví, hoặc thanh toán nạp tiền vào thẻ tín dụng); EXPENSE nếu tiền ra/chuyển đi/quẹt thẻ/mua hàng/thu phí/rút tiền. Dấu + / - trước số tiền là căn cứ mạnh nhất.",
    "- account, account_tail, is_credit: So khớp chính xác theo TÀI KHOẢN CỦA NGƯỜI DÙNG (ưu tiên khớp 4 số cuối STK/thẻ và nhãn (credit)).",
    "- balance & balance_kind: Số dư TK/ví thì balance_kind='balance'; hạn mức khả dụng thẻ thì 'available'; dư nợ thẻ thì 'debt'. Tuyệt đối không lấy nhầm số tiền giao dịch hay mã GD làm balance.",
    "- category: Chọn ĐÚNG TÊN 1 hạng mục cùng chiều tiền. Luôn ưu tiên ĐIỀU NGƯỜI DÙNG DẶN và CÁC LẦN NGƯỜI DÙNG ĐÃ SỬA. Chuyển khoản cá nhân không rõ mục đích thì chọn 'Khác' (chi) hoặc 'Lương & Thu nhập' (thu).",
    "- confidence: Phản ánh độ chắc chắn rằng ĐÂY LÀ giao dịch thật, đúng amount và đúng type (để 0.85–0.99 khi rõ nguồn tài chính, số tiền và chiều tiền, kể cả khi xếp mục 'Khác'; chỉ để < 0.75 khi mơ hồ số tiền hoặc thu/chi).",
    "- note: Viết gọn (<= 80 ký tự), có dấu tiếng Việt khi phù hợp, không chép nguyên văn cả thông báo.",
    "Trả về mảng JSON, mỗi thông báo đúng một phần tử, giữ nguyên id.",
  ].join("\n");

  function buildPrompt(items, ctx) {
    var lines = contextLines(ctx);
    lines.push("");
    lines.push("THÔNG BÁO:");
    items.forEach(function (it) {
      var t = it.postTime ? new Date(it.postTime) : null;
      var when = t && !isNaN(t) ? " | nhận lúc " + t.toLocaleString("sv-SE", { timeZone: "Asia/Ho_Chi_Minh" }).slice(0, 16) : "";
      var body = ((it.title ? it.title + " | " : "") + (it.text || "")).replace(/\s+/g, " ").slice(0, 600);
      lines.push("[id=" + it.id + "] app=" + (it.packageName || "dán tay") + when + " | " + body);
    });
    return lines.join("\n");
  }

  function contextLines(ctx) {
    var lines = [];
    lines.push("HÔM NAY: " + (ctx.today || new Date().toISOString().slice(0, 10)));
    lines.push("HẠNG MỤC CHI: " + (ctx.expenseCats || []).join(", "));
    lines.push("HẠNG MỤC THU: " + (ctx.incomeCats || []).join(", "));
    lines.push("TÀI KHOẢN CỦA NGƯỜI DÙNG: " + ((ctx.accounts || []).join("; ") || "chưa có"));
    if (ctx.rules && ctx.rules.trim()) lines.push("ĐIỀU NGƯỜI DÙNG DẶN:\n" + ctx.rules.trim());
    if (ctx.examples && ctx.examples.length) {
      lines.push("CÁC LẦN NGƯỜI DÙNG ĐÃ SỬA (làm theo y hệt khi gặp lại):");
      ctx.examples.slice(0, 12).forEach(function (e) { lines.push("- \"" + e.text + "\" → " + (e.ignore ? "KHÔNG phải giao dịch cần ghi, bỏ qua (is_transaction=false)" : e.category + (e.type === "INCOME" ? " (thu)" : " (chi)"))); });
    }
    return lines;
  }

  function speechPrompt(text, ctx, alts) {
    var lines = contextLines(ctx);
    var now = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Ho_Chi_Minh" }).slice(0, 16);
    lines.push("BÂY GIỜ: " + now);
    lines.push("");
    lines.push("Người dùng vừa NÓI với trợ lý Mai (văn bản do máy nhận giọng nói chuyển ra, có thể sai chính tả, thiếu dấu):");
    lines.push("\"" + String(text || "").slice(0, 500) + "\"");
    if (alts && alts.length) {
      lines.push("Máy còn nghe ra các cách khác của CÙNG câu đó (dùng để đoán chữ/số bị nghe sai, KHÔNG phải câu khác):");
      alts.slice(0, 3).forEach(function (a) { lines.push("- \"" + String(a).slice(0, 300) + "\""); });
    }
    lines.push("Bỏ qua tiếng gọi 'Mai ơi' và các từ đệm (ờ, à, nhé, giúp anh...).");
    lines.push("Đây là người dùng tự kể khoản thu/chi của MÌNH, nên mỗi khoản tiền được kể là một giao dịch (is_transaction=true). Đặt id lần lượt v1, v2, ...");
    lines.push("Cách nói tiền: 45k/45 nghìn/45 ngàn = 45000; 2 trăm rưỡi = 250000; 1 củ/1 triệu/1 chai = 1000000; 1 triệu 2 / 1 tr 2 = 1200000; 50 = 50000 nếu nói về tiêu vặt.");
    lines.push("Chi (tiêu, trả, mua, ăn, đổ xăng, chuyển cho, cho vay...) = EXPENSE; thu (nhận, được, lương, thưởng, bán...) = INCOME.");
    lines.push("account: 'tiền mặt' → tài khoản tiền mặt; nhắc tên ngân hàng/ví/thẻ → tài khoản đó; không nói thì để trống.");
    lines.push("date: tính từ BÂY GIỜ ('nãy', 'vừa xong' = bây giờ; 'sáng nay' = 08:00 hôm nay; 'trưa' = 12:00; 'tối qua' = 19:00 hôm qua; 'hôm qua' = cùng giờ hôm qua).");
    lines.push("note: ngắn gọn, có dấu, ví dụ 'Ăn trưa'. Nếu câu nói không có khoản tiền nào thì trả 1 phần tử id=v1, is_transaction=false.");
    return lines.join("\n");
  }

  function imagePrompt(ctx) {
    var lines = contextLines(ctx);
    var now = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Ho_Chi_Minh" }).slice(0, 16);
    lines.push("BÂY GIỜ: " + now);
    lines.push("");
    lines.push("ẢNH ĐÍNH KÈM là ảnh chụp màn hình điện thoại hoặc ảnh chụp hoá đơn/biên lai.");
    lines.push("Liệt kê TỪNG giao dịch tiền nhìn thấy trong ảnh (ảnh lịch sử giao dịch có thể có nhiều dòng; biên lai/hoá đơn thường chỉ 1 giao dịch – lấy TỔNG TIỀN phải trả, không lấy từng món).");
    lines.push("Đặt id lần lượt img1, img2, ... Đọc kỹ dấu +/-, chữ 'nhận', 'chuyển', 'thanh toán' để biết thu hay chi. Số dư, hạn mức, mã giao dịch, số tài khoản, số điện thoại KHÔNG phải số tiền giao dịch.");
    lines.push("amount_text: chép nguyên văn số tiền như trong ảnh. amount phải đúng bằng con số đó (đã quy đổi VND nếu là ngoại tệ).");
    lines.push("note: tên cửa hàng/người nhận/người chuyển hoặc nội dung chuyển khoản trong ảnh.");
    lines.push("date: đọc kỹ ngày và giờ giao dịch trên biên lai/hoá đơn/dòng lịch sử và trả về dạng YYYY-MM-DDTHH:mm.");
    lines.push("Nếu ảnh không có giao dịch nào thì trả về 1 phần tử id=img1, is_transaction=false và ghi lý do.");
    return lines.join("\n");
  }

  async function callModel(m, key, userParts, opts) {
    var gen = {
      thinkingConfig: m.thinking,
      responseMimeType: "application/json",
      responseSchema: SCHEMA,
    };
    if (opts && opts.mediaResolution) gen.mediaResolution = opts.mediaResolution;
    var body = {
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: "user", parts: userParts }],
      generationConfig: gen,
    };
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, m.timeout);
    var res;
    try {
      res = await fetch(BASE + m.id + ":generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
    } catch (e) {
      throw Object.assign(new Error(e && e.name === "AbortError" ? "Gemini trả lời quá lâu" : (navigator.onLine === false ? "Đang mất mạng" : "Gemini đang quá tải hoặc mạng chập chờn")), { code: navigator.onLine === false ? "offline" : "network" });
    } finally { clearTimeout(timer); }
    var data = null;
    try { data = await res.json(); } catch (e) {}
    if (!res.ok) {
      var msg = (data && data.error && data.error.message) || ("HTTP " + res.status);
      var retryMs = 0;
      try { (data.error.details || []).forEach(function (d) { if (d && d.retryDelay) retryMs = Math.max(retryMs, parseFloat(d.retryDelay) * 1000 || 0); }); } catch (x) {}
      var rm = /retry in\s+(?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i.exec(msg);
      if (!retryMs && rm) retryMs = ((+rm[1] || 0) * 3600 + (+rm[2] || 0) * 60 + (parseFloat(rm[3]) || 0)) * 1000;
      var daily = /per day|PerDay/i.test(msg);
      var code = (res.status === 400 && /api key/i.test(msg)) || res.status === 401 || res.status === 403 ? "bad_key" : res.status === 429 ? "quota" : res.status === 404 ? "gone" : res.status >= 500 ? "server" : "http";
      throw Object.assign(new Error(msg), { code: code, status: res.status, retryMs: retryMs, daily: daily });
    }
    var parts = (data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
    var text = parts.filter(function (p) { return p.text && !p.thought; }).map(function (p) { return p.text; }).join("");
    var arr;
    try { arr = JSON.parse(text); } catch (e) { throw Object.assign(new Error("Gemini trả về dữ liệu lạ"), { code: "parse" }); }
    return Array.isArray(arr) ? arr : [arr];
  }

  async function analyze(items, ctx) {
    if (isLocalReady()) {
      var raw = await callLocalAI(LOCAL_SYSTEM, buildPrompt(items, ctx || {}), 512, 90000);
      lastModel = "qwen2.5-1.5b-local";
      try { localStorage.setItem("vina_gem_last_model", lastModel); } catch (e) {}
      return normalizeItems(extractJsonArray(raw));
    }
    return run([{ text: buildPrompt(items, ctx || {}) }]);
  }

  async function analyzeSpeech(text, ctx, alts) {
    if (isLocalReady()) {
      var raw = await callLocalAI(LOCAL_SYSTEM, speechPrompt(text, ctx || {}, alts), 384, 60000);
      lastModel = "qwen2.5-1.5b-local";
      try { localStorage.setItem("vina_gem_last_model", lastModel); } catch (e) {}
      return normalizeItems(extractJsonArray(raw), "v");
    }
    return run([{ text: speechPrompt(text, ctx || {}, alts) }]);
  }

  async function ocrExtractText(file) {
    if (!window.Tesseract) throw Object.assign(new Error("Chưa tải xong thư viện OCR"), { code: "ocr" });
    var ocrOpts = window.VINA_OFFLINE_OCR ? Object.assign({}, window.VINA_OFFLINE_OCR, { logger: function () {} }) : { logger: function () {} };
    if (window.VinaOCR && window.VinaOCR.scan) {
      var res = await window.VinaOCR.scan(file, window.Tesseract, ocrOpts);
      return (res && res.text) ? String(res.text) : "";
    }
    var r = await window.Tesseract.recognize(file, "vie+eng", ocrOpts);
    return (r && r.data && r.data.text) ? String(r.data.text) : "";
  }

  async function analyzeImage(image, ctx) {
    if (isLocalReady()) {
      if (!image || !image.file) throw Object.assign(new Error("Thiếu file ảnh để OCR"), { code: "ocr" });
      var ocrText = (await ocrExtractText(image.file)).trim();
      if (!ocrText) {
        return [{ id: "img1", is_transaction: false, reason: "Không đọc được chữ trong ảnh" }];
      }
      var lines = contextLines(ctx || {});
      var now = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Ho_Chi_Minh" }).slice(0, 16);
      lines.push("BÂY GIỜ: " + now);
      lines.push("");
      lines.push("VĂN BẢN OCR ĐỌC TỪ ẢNH HOÁ ĐƠN / BIÊN LAI / LỊCH SỬ GIAO DỊCH:");
      lines.push(ocrText.slice(0, 1500));
      lines.push("");
      lines.push("Trích xuất giao dịch từ văn bản trên, đặt id lần lượt img1, img2... Nếu là hoá đơn nhiều món chỉ lấy 1 giao dịch TỔNG THANH TOÁN. Trả về mảng JSON.");
      var raw = await callLocalAI(LOCAL_SYSTEM, lines.join("\n"), 512, 90000);
      lastModel = "qwen2.5-1.5b-local+ocr";
      try { localStorage.setItem("vina_gem_last_model", lastModel); } catch (e) {}
      return normalizeItems(extractJsonArray(raw), "img").map(checkImageAmount);
    }
    return run([{ inline_data: { mime_type: image.mimeType, data: image.data } }, { text: imagePrompt(ctx || {}) }], { models: IMAGE_MODELS, mediaResolution: "MEDIA_RESOLUTION_HIGH" })
      .then(function (arr) { return arr.map(checkImageAmount); });
  }

  function parseVnd(t) {
    var s = String(t || "").toLowerCase();
    if (/[a-zà-ỹ$€¥£]/.test(s.replace(/vnd|vnđ|đ|₫/g, ""))) return null;
    var nums = s.replace(/\s+/g, "").match(/\d[\d.,]*/g);
    if (!nums || nums.length !== 1 || !/^\d{1,3}(?:([.,])\d{3}(?:\1\d{3})*)?$|^\d+$/.test(nums[0].replace(/[.,]$/, ""))) return null;
    var n = parseInt(nums[0].replace(/[.,]/g, ""), 10);
    return n > 0 ? n : null;
  }
  function checkImageAmount(g) {
    if (!g || !g.is_transaction || !g.amount_text) return g;
    var n = parseVnd(g.amount_text);
    if (n && Math.abs(n) !== Math.abs(g.amount || 0)) {
      g.amount = Math.abs(n);
      g.confidence = Math.min(typeof g.confidence === "number" ? g.confidence : 1, 0.7);
    }
    return g;
  }

  function prepareImage(file) {
    return new Promise(function (resolve, reject) {
      if (isLocalReady()) {
        return resolve({ file: file, mimeType: file.type || "image/jpeg", data: "" });
      }
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        try {
          var max = 2560, w = img.naturalWidth, h = img.naturalHeight, k = Math.min(1, max / Math.max(w, h));
          var c = document.createElement("canvas");
          c.width = Math.round(w * k); c.height = Math.round(h * k);
          var g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
          var d = c.toDataURL("image/jpeg", 0.92);
          URL.revokeObjectURL(url);
          resolve({ file: file, mimeType: "image/jpeg", data: d.slice(d.indexOf(",") + 1) });
        } catch (e) { URL.revokeObjectURL(url); reject(e); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("Không đọc được ảnh")); };
      img.src = url;
    });
  }

  async function run(userParts, opts) {
    var list = (opts && opts.models) || MODELS;
    var key = getKey();
    if (!key) throw Object.assign(new Error("Chưa tải model AI offline hoặc chưa có Gemini API key"), { code: "no_key" });
    var b = blocked(), now = Date.now(), last = null, soonest = Infinity;
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (b[m.id] && b[m.id] > now) { soonest = Math.min(soonest, b[m.id] - now); continue; }
      try {
        var out;
        try { out = await callModel(m, key, userParts, opts); }
        catch (e1) {
          if (opts && opts.mediaResolution && e1.status === 400 && /media.?resolution/i.test(e1.message)) out = await callModel(m, key, userParts, null);
          else throw e1;
        }
        lastModel = m.id;
        try { localStorage.setItem("vina_gem_last_model", m.id); } catch (e) {}
        return out;
      } catch (e) {
        last = e;
        if (e.code === "bad_key" || e.code === "offline") throw e;
        var wait = e.code === "quota" ? (e.retryMs || (e.daily ? 3 * 3600000 : 60000)) : e.code === "gone" ? 30 * 86400000 : 120000;
        block(m.id, wait);
        soonest = Math.min(soonest, wait);
      }
    }
    var err = last || Object.assign(new Error("Mọi model miễn phí đang hết lượt"), { code: "quota" });
    if (!last) err.code = "quota";
    err.retryMs = isFinite(soonest) ? soonest : 60000;
    err.allModels = true;
    throw err;
  }

  function explain(e) {
    var c = e && e.code;
    if (c === "no_key") return "Chưa tải model AI offline (Qwen2.5-1.5B) ở mục Cài đặt.";
    if (c === "local_ai" || c === "timeout" || c === "parse" || c === "ocr") return (e && e.message) || "AI offline chưa xử lý được.";
    if (c === "bad_key") return "Gemini từ chối key (sai hoặc đã bị khoá). Kiểm tra lại key.";
    var t = e && e.retryMs ? (e.retryMs >= 3600000 ? Math.floor(e.retryMs / 3600000) + " giờ " + Math.round((e.retryMs % 3600000) / 60000) + " phút" : Math.max(1, Math.round(e.retryMs / 60000)) + " phút") : "";
    if (e && e.allModels && c !== "no_key") return "Cả 3 model Gemini miễn phí đang hết lượt hoặc quá tải." + (t ? " App tự gửi lại sau " + t + "." : " App tự thử lại sau.");
    if (c === "quota") return "Hết lượt gọi Gemini miễn phí." + (t ? " App tự gửi lại sau " + t + "." : " App tự thử lại sau.");
    if (c === "offline") return "Đang mất mạng. Có mạng app gửi ngay.";
    if (c === "server") return "Máy chủ Gemini đang quá tải. App tự thử lại sau ít phút.";
    if (c === "network") return e.message + ". App tự thử lại sau ít phút.";
    return (e && e.message) || "Lỗi không rõ";
  }

  var localApi = {
    isSupported: localSupported,
    isReady: isLocalReady,
    status: localStatus,
    download: function (url) { if (localSupported()) window.MaiBridge.downloadLocalModel(url || ""); },
    cancelDownload: function () { if (localSupported()) window.MaiBridge.cancelLocalModelDownload(); },
    deleteModel: function () { if (localSupported()) window.MaiBridge.deleteLocalModel(); },
    unload: function () { if (localSupported()) window.MaiBridge.unloadLocalModel(); },
  };

  window.VinaGemini = {
    MODEL: MODEL,
    MODELS: MODELS,
    local: localApi,
    isOfflineCapable: isOfflineCapable,
    lastModel: function () { try { return localStorage.getItem("vina_gem_last_model") || lastModel; } catch (e) { return lastModel; } },
    blockedUntil: blocked,
    analyze: analyze,
    analyzeImage: analyzeImage,
    analyzeSpeech: analyzeSpeech,
    checkImageAmount: checkImageAmount,
    prepareImage: prepareImage,
    hasKey: hasKey,
    keySource: keySource,
    explain: explain,
    buildPrompt: buildPrompt,
  };
})();
