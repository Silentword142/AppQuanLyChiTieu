// Chạy: node test/gemini.test.js – đối chiếu kết quả Gemini với chữ gốc (web/gemini.js), giả lập mạng
const store = {};
global.localStorage = { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } };
global.window = { MaiAgent: require("../web/mai.js") };
require("../web/gemini.js");
const G = global.window.VinaGemini, Mai = global.window.MaiAgent;
let pass = 0, fail = 0;
const eq = (name, got, exp) => { if (JSON.stringify(got) === JSON.stringify(exp)) pass++; else { fail++; console.log("✗", name, "got", JSON.stringify(got), "exp", JSON.stringify(exp)); } };
const POST = Date.parse("2026-11-06T12:35:00+07:00");
const job = (text, extra) => { const n = { packageName: "com.mbmobile", title: "MB Bank", text, postTime: POST }; const r = Mai.parse(n); return { ...n, id: "a", source: "notification", local: r.ok ? r : null, ...extra }; };
const MB = "TK 0123xxx456|GD: -45,000VND 06/11/26 12:30|SD: 1,200,000VND|ND: thanh toan Highlands Coffee";
const ok = { id: "a", is_transaction: true, amount_text: "-45,000VND", amount: 45000, type: "EXPENSE", balance: 1200000, date: "2026-11-06T12:30", confidence: 0.95 };
const chk = (j, g) => G.crossCheck(j, { ...ok, ...g });

eq("đúng hết: không nghi ngờ", chk(job(MB), {}).doubts, []);
eq("lấy nhầm số dư làm số tiền", chk(job(MB), { amount_text: "1,200,000VND", amount: 1200000 }).g.amount, 45000);
const made = chk(job(MB), { amount_text: null, amount: 54000 });
eq("số bịa: dùng số trên máy + hỏi lại", [made.g.amount, made.doubts.length], [45000, 1]);
eq("chép đúng nhưng chốt sai số", [chk(job(MB), { amount: 450000 }).g.amount, chk(job(MB), { amount: 450000 }).doubts.length], [45000, 1]);
eq("ngược dấu", chk(job(MB), { type: "INCOME" }).doubts, ["Chưa rõ thu hay chi"]);
eq("số dư bịa bị bỏ", chk(job(MB), { balance: 999999 }).g.balance, null);
eq("số dư đúng giữ lại", chk(job(MB), {}).g.balance, 1200000);
eq("đảo ngày/tháng bị bỏ", chk(job(MB), { date: "2026-06-11T12:30" }).g.date, null);
eq("Gemini bỏ sót khoản có dấu rõ", chk(job(MB), { is_transaction: false, skip_kind: "other" }).useLocal, true);
eq("anh đã dặn bỏ qua thì thôi", chk(job(MB), { is_transaction: false, skip_kind: "user_rule" }).doubts, []);
eq("ngoại tệ luôn hỏi lại", chk(job("The *1234 thanh toan USD 12.99 tai OPENAI", { local: null }), { amount_text: "USD 12.99", currency: "USD", amount: 340000 }).doubts.length, 1);

// ảnh: đối chiếu số chép nguyên văn
const img = (amount_text, amount, x) => { const r = G.checkImageAmount({ is_transaction: true, amount_text, amount, type: "EXPENSE", confidence: 0.95, ...x }); return [r.amount, r.confidence]; };
eq("ảnh khớp", img("-1.250.000 VND", 1250000), [1250000, 0.95]);
eq("ảnh có phần lẻ", img("85,000.00đ", 8500000), [85000, 0.7]);
eq("ảnh 250k", img("250k", 250), [250000, 0.7]);
eq("ảnh ₫ đứng trước", img("₫129.000", 129000), [129000, 0.95]);
eq("ảnh ngược dấu", img("+55.000đ", 55000), [55000, 0.7]);
eq("ảnh theo dấu cộng", G.checkImageAmount({ is_transaction: true, amount_text: "+55.000đ", amount: 55000, type: "EXPENSE", confidence: 1 }).type, "INCOME");
eq("ảnh ngoại tệ", img("$12.99", 340000, { currency: "USD" }), [340000, 0.6]);

eq("số âm vẫn nhận", G.normalizeItems([{ id: "a", is_transaction: true, amount: -45000 }])[0].amount, 45000);

// cắt ảnh dài
eq("ảnh màn hình thường: 1 phần", G.planTiles(1080, 2400).length, 1);
const t = G.planTiles(1080, 9000);
eq("ảnh dài: phủ kín", [t[0].y, t[t.length - 1].y + t[t.length - 1].h], [0, 9000]);
eq("ảnh dài: mép chồng nhau", t.every((x, i) => !i || x.y < t[i - 1].y + t[i - 1].h), true);
eq("ảnh cực dài: tối đa 8 phần, phủ kín", [G.planTiles(1080, 40000).length, G.planTiles(1080, 40000).every((x, i, a) => !i || x.y < a[i - 1].y + a[i - 1].h)], [8, true]);

const tx = (a, hm, d = "2026-12-28") => ({ is_transaction: true, amount: a, type: "EXPENSE", date: `${d}T${hm}` });
eq("mép: trùng 2 dòng, ngày lệch", G.seamOverlap([tx(1, "09:00"), tx(2, "08:00"), tx(3, "07:00")], [tx(2, "08:00", "2026-12-29"), tx(3, "07:00", "2026-12-29"), tx(4, "06:00")]), 2);
eq("mép: dòng cuối bị cắt", G.seamOverlap([tx(1, "09:00"), tx(2, "08:00"), tx(9, "07:00")], [tx(2, "08:00"), tx(3, "07:00")]), 1);
eq("mép: cùng số tiền khác giờ là khoản khác", G.seamOverlap([tx(5, "09:00")], [tx(5, "08:00")]), 0);

// tin thật có đuôi OTP / quảng cáo không bị gạt
const p = (text, pkg = "com.VCB") => { const r = Mai.parse({ packageName: pkg, title: "", text, postTime: POST }); return r.ok ? [r.type, r.amount] : [r.reason, !!r.maybe]; };
eq("đuôi cảnh báo OTP", p("TK 1903xxxx890 so tien 250,000 VND da chuyen den NGUYEN VAN A. Quy khach khong cung cap ma OTP cho bat ky ai"), ["EXPENSE", 250000]);
eq("OTP thật vẫn bỏ", p("Ma OTP cua ban la 123456 cho giao dich 500,000 VND. Khong chia se OTP cho bat ky ai"), ["otp", false]);
eq("đuôi ưu đãi hoàn tiền vẫn là chi", p("The *1234 giao dich 500,000 VND tai SHOPEE luc 10:20 06/11/2026 thanh cong. Uu dai hoan tien den 10%"), ["EXPENSE", 500000]);
eq("MoMo + ưu đãi", p("Thanh toán hoá đơn điện 450.000đ thành công. Ưu đãi nạp thẻ giảm giá 10%", "com.mservice.momotransfer"), ["EXPENSE", 450000]);
eq("nội dung CK có chữ thất bại: nhờ Gemini xem lại", p("TK 0123xxx456|GD: -45,000VND|SD: 1,200,000VND|ND: GD that bai lan truoc tra lai"), ["failed_or_pending", true]);
eq("quảng cáo thuần vẫn bỏ", p("Giam ngay 50,000 VND khi thanh toan hoa don. Uu dai co han"), ["promo", false]);
eq("thanh toán không thành công vẫn bỏ", p("Thanh toan 90,000 VND tai CGV khong thanh cong"), ["failed_or_pending", false]);

const two = Mai.splitGrouped({ packageName: "com.mbmobile", title: "MB Bank", text: "TK 0123xxx456|GD: -11,000VND 06/11/26 09:01|SD: 4,689,000VND|ND: phi SMS\nTK 0123xxx456|GD: +3,500,000VND 06/11/26 09:20|SD: 8,189,000VND|ND: LUONG T11", postTime: POST });
eq("tách thông báo gộp", two && two.map(x => Mai.parse(x).amount), [11000, 3500000]);
eq("một giao dịch nhiều dòng thì không tách", Mai.splitGrouped({ packageName: "vn.com.techcombank.bb.app", title: "Techcombank", text: "Tài khoản: 1903xxxx890\nSố tiền: + VND 1,500,000\nSố dư: VND 10,250,000", postTime: POST }), null);
const neg = chk(job("TK 0123xxx456|GD: -33,000VND|SD: 4,700,000VND|ND: GD that bai lan truoc tra lai"), { amount_text: "-33,000VND", amount: 33000, type: "INCOME" });
eq("dấu trừ thắng suy luận của Gemini", [neg.g.type, neg.doubts.length], ["EXPENSE", 1]);

// lời nhắc: nguồn hiển thị tên, giữ ranh giới dòng, không loại Shopee
const prompt = G.buildPrompt([{ id: "a", packageName: "com.VCB", title: "VCB", text: "dòng 1\ndòng 2", postTime: POST }], {});
eq("lời nhắc", prompt.includes("nguồn=Vietcombank | nhận lúc 2026-11-06 12:35 | VCB / dòng 1 / dòng 2"), true);

// AI trên máy chỉ là dự phòng, trừ khi anh chọn "Chỉ trên máy"
(async () => {
  const calls = [];
  global.window.MaiBridge = { hasLocalAI: () => true, localAIStatus: () => '{"supported":true,"downloaded":true}',
    runLocalAI: id => { calls.push("local"); setTimeout(() => global.window.__onLocalAIResult({ id, text: '[{"id":"a","is_transaction":true,"amount":45000,"type":"EXPENSE"}]' }), 0); } };
  let up = true;
  global.fetch = async (url, o) => { calls.push("gemini"); global.lastBody = JSON.parse(o.body); if (!up) return { ok: false, status: 429, json: async () => ({ error: { message: "quota" } }) };
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify([ok]) }] } }] }) }; };
  store.vina_gemini_key = "test";
  await G.analyze([job(MB)], {}); eq("mặc định dùng Gemini", calls.splice(0), ["gemini"]);
  const props = Object.keys(lastBody.generationConfig.responseSchema.items.properties);
  eq("bằng chứng đứng trước kết luận", props.indexOf("amount_text") < props.indexOf("amount") && props.indexOf("evidence") < props.indexOf("is_transaction"), true);
  await G.analyzeImage({ mimeType: "image/jpeg", data: "x", tiles: ["x", "y"] }, {}); calls.length = 0;
  eq("ảnh dài gửi đủ phần", [lastBody.contents[0].parts.length, /cắt thành 2 phần/.test(lastBody.contents[0].parts[2].text)], [3, true]);
  const long = await G.analyzeImage({ mimeType: "image/jpeg", data: "x", tiles: ["1", "2", "3", "4", "5"] }, {});
  eq("ảnh rất dài: đọc 2 cụm, bỏ dòng trùng ở mép", [calls.splice(0).length, long.length, lastBody.contents[0].parts.length], [2, 1, 3]);
  G.setMode("offline"); await G.analyze([job(MB)], {}); eq("chỉ trên máy", calls.splice(0), ["local"]);
  G.setMode("gemini"); up = false; const r = await G.analyze([job(MB)], {});
  eq("Gemini hết lượt -> máy đọc thay", [calls[calls.length - 1], r[0].amount], ["local", 45000]);
  console.log(`gemini: ${pass} đạt, ${fail} lỗi`);
  process.exit(fail ? 1 : 0);
})();
