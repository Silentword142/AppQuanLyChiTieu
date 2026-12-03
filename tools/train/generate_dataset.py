#!/usr/bin/env python3
"""
Sinh tập dữ liệu huấn luyện (ChatML JSONL) cho model Spendy (Qwen2.5-0.5B-Instruct).
Bao gồm 4 nhóm dữ liệu tiếng Việt:
  1) Thông báo biến động số dư ngân hàng / ví điện tử (thu & chi)
  2) Thông báo nhiễu cần bỏ qua (OTP, quảng cáo, nhắc nợ, thất bại, chat)
  3) Câu nói giọng nói ("Mai ơi...")
  4) Văn bản OCR từ hoá đơn / biên lai chuyển khoản

Chạy: python3 tools/train/generate_dataset.py --out spendy_train.jsonl --count 1200
"""
import argparse
import json
import random
from datetime import datetime, timedelta

SYSTEM_PROMPT = (
    "Bạn là bộ trích xuất giao dịch tài chính cho app chi tiêu Spendy tại Việt Nam.\n"
    "Chỉ trả về DUY NHẤT một mảng JSON hợp lệ (không giải thích thêm, không markdown).\n"
    "Mỗi phần tử gồm: id, is_transaction, amount, type ('EXPENSE'|'INCOME'), category, account, note, date ('YYYY-MM-DDTHH:mm'), confidence, reason."
)

EXPENSE_CATS = ["Ăn uống", "Di chuyển", "Mua sắm", "Hoá đơn & Tiện ích", "Giải trí", "Sức khoẻ", "Giáo dục", "Gia đình", "Khác"]
INCOME_CATS = ["Lương & Thu nhập", "Thưởng", "Hoàn tiền", "Bán hàng", "Khác"]
ACCOUNTS = ["Vietcombank *1234", "Techcombank *5678", "MB Bank *9012", "BIDV *3456", "ACB *7890", "MoMo", "ZaloPay", "Tiền mặt", "TPBank Visa (credit) *4321"]

MERCHANTS = [
    ("HIGHLANDS COFFEE", "Ăn uống", "Cà phê Highlands"),
    ("PHUC LONG", "Ăn uống", "Trà sữa Phúc Long"),
    ("GRAB*FOOD", "Ăn uống", "Đặt đồ ăn GrabFood"),
    ("SHOPEEFOOD", "Ăn uống", "Đặt đồ ăn ShopeeFood"),
    ("CIRCLE K", "Ăn uống", "Mua đồ Circle K"),
    ("WINMART", "Mua sắm", "Đi siêu thị WinMart"),
    ("BACH HOA XANH", "Ăn uống", "Mua thực phẩm Bách Hoá Xanh"),
    ("GRAB*RIDE", "Di chuyển", "Đi xe Grab"),
    ("XANH SM", "Di chuyển", "Đi xe Xanh SM"),
    ("PETROLIMEX", "Di chuyển", "Đổ xăng Petrolimex"),
    ("SHOPEE", "Mua sắm", "Mua hàng Shopee"),
    ("LAZADA", "Mua sắm", "Mua hàng Lazada"),
    ("NETFLIX.COM", "Giải trí", "Gia hạn Netflix"),
    ("APPLE.COM/BILL", "Giải trí", "Thanh toán Apple"),
    ("EVN HANOI", "Hoá đơn & Tiện ích", "Tiền điện EVN"),
    ("VNPT", "Hoá đơn & Tiện ích", "Cước mạng VNPT"),
    ("LONG CHAU", "Sức khoẻ", "Mua thuốc Long Châu"),
]

VOICE_EXPENSES = [
    ("nãy anh ăn phở hết {amt_txt}", "Ăn uống", "Ăn phở"),
    ("trưa nay uống cà phê {amt_txt} tiền mặt", "Ăn uống", "Uống cà phê"),
    ("vừa đổ xăng {amt_txt}", "Di chuyển", "Đổ xăng"),
    ("chi {amt_txt} mua đồ siêu thị", "Mua sắm", "Mua đồ siêu thị"),
    ("trả tiền grab hết {amt_txt}", "Di chuyển", "Đi xe Grab"),
    ("mới đóng tiền điện {amt_txt} qua VCB", "Hoá đơn & Tiện ích", "Đóng tiền điện"),
    ("mua thuốc hết {amt_txt} tiền mặt", "Sức khoẻ", "Mua thuốc"),
    ("tối qua đi nhậu với bạn hết {amt_txt}", "Ăn uống", "Đi ăn nhậu"),
]

VOICE_INCOMES = [
    ("vừa nhận lương {amt_txt} về Techcombank", "Lương & Thu nhập", "Nhận lương"),
    ("được hoàn tiền {amt_txt} vào MoMo", "Hoàn tiền", "Hoàn tiền"),
    ("khách chuyển khoản trả {amt_txt} tiền hàng", "Bán hàng", "Thu tiền bán hàng"),
    ("sếp thưởng nóng {amt_txt}", "Thưởng", "Tiền thưởng"),
]

NOISE_NOTIFS = [
    ("com.zing.zalo", "Nguyễn Văn A", "Tối nay chuyển anh 500k tiền ăn nhé"),
    ("com.facebook.orca", "Trần B", "Nhận được 2.000.000đ chưa bạn ơi"),
    ("com.shopee.app", "Shopee", "Đơn hàng #261203ABC đã giao thành công"),
    ("com.grabtaxi.passenger", "Grab", "Tài xế đang trên đường đến đón bạn"),
    ("com.VCB", "Vietcombank", "Ma OTP cua quy khach la 482910. Tuyet doi khong chia se"),
    ("vn.momo.app", "MoMo", "Tặng bạn voucher giảm 50.000đ khi thanh toán hoá đơn điện"),
    ("com.techcombank.bb.app", "Techcombank", "Nhắc nhở: Đến hạn thanh toán sao kê thẻ tín dụng 5.200.000 VND"),
    ("com.mbmobile", "MB Bank", "Giao dịch chuyển khoản 1.500.000 VND thất bại do hết thời gian chờ"),
    ("com.evn.app", "EVN", "Thông báo tiền điện kỳ 11/2026 là 850.000đ. Vui lòng thanh toán trước 15/12"),
]


def fmt_vnd(n: int) -> str:
    return f"{n:,}".replace(",", ".")


def ctx_header(today_str: str) -> str:
    return (
        f"HÔM NAY: {today_str}\n"
        f"HẠNG MỤC CHI: {', '.join(EXPENSE_CATS)}\n"
        f"HẠNG MỤC THU: {', '.join(INCOME_CATS)}\n"
        f"TÀI KHOẢN CỦA NGƯỜI DÙNG: {'; '.join(ACCOUNTS)}"
    )


def gen_bank_tx(rng: random.Random, base_dt: datetime):
    dt = base_dt - timedelta(minutes=rng.randint(0, 60 * 24 * 10))
    today_str = dt.strftime("%Y-%m-%d")
    when_str = dt.strftime("%Y-%m-%d %H:%M")
    iso_dt = dt.strftime("%Y-%m-%dT%H:%M")
    bal = rng.randint(10, 500) * 100000
    is_income = rng.random() < 0.25

    if is_income:
        amt = rng.choice([50000, 120000, 250000, 500000, 1500000, 5000000, 15000000])
        cat = rng.choice(["Lương & Thu nhập", "Hoàn tiền", "Bán hàng"])
        note = "Nhận chuyển khoản" if cat != "Lương & Thu nhập" else "Nhận lương tháng"
        acc_choice = rng.choice([
            ("com.VCB", "Vietcombank", "Vietcombank *1234", f"SD TK 1234 +{fmt_vnd(amt)}VND luc {dt.strftime('%d-%m-%Y %H:%M:%S')}. SD {fmt_vnd(bal)}VND. ND: {note}"),
            ("com.techcombank.bb.app", "Techcombank", "Techcombank *5678", f"TK 5678 +{fmt_vnd(amt)} VND. So du: {fmt_vnd(bal)} VND. ND: {note}"),
            ("vn.momo.app", "MoMo", "MoMo", f"Bạn vừa nhận +{fmt_vnd(amt)}đ từ NGUYEN VAN B. Số dư ví: {fmt_vnd(bal)}đ"),
        ])
        tx_type = "INCOME"
    else:
        amt = rng.choice([25000, 35000, 45000, 65000, 89000, 149000, 230000, 450000, 1250000])
        merchant, cat, note = rng.choice(MERCHANTS)
        acc_choice = rng.choice([
            ("com.VCB", "Vietcombank", "Vietcombank *1234", f"SD TK 1234 -{fmt_vnd(amt)}VND luc {dt.strftime('%d-%m-%Y %H:%M:%S')}. SD {fmt_vnd(bal)}VND. ND: Thanh toan {merchant}"),
            ("com.techcombank.bb.app", "Techcombank", "Techcombank *5678", f"TK 5678 -{fmt_vnd(amt)} VND. So du: {fmt_vnd(bal)} VND. ND: {merchant}"),
            ("com.mbmobile", "MB Bank", "MB Bank *9012", f"TK 9012 GD: -{fmt_vnd(amt)}VND {dt.strftime('%d/%m/%y %H:%M')} SD: {fmt_vnd(bal)}VND ND: {merchant}"),
            ("vn.momo.app", "MoMo", "MoMo", f"Thanh toán thành công {fmt_vnd(amt)}đ cho {merchant}. Số dư ví: {fmt_vnd(bal)}đ"),
            ("com.tpbank.mb", "TPBank", "TPBank Visa (credit) *4321", f"The *4321 chi tieu -{fmt_vnd(amt)} VND tai {merchant}. Han muc kha dung: {fmt_vnd(bal)} VND"),
        ])
        tx_type = "EXPENSE"

    pkg, title, acc_name, body = acc_choice
    user_msg = (
        f"{ctx_header(today_str)}\n\n"
        f"THÔNG BÁO:\n"
        f"[id=n1] app={pkg} | nhận lúc {when_str} | {title} | {body}"
    )
    ans = [{
        "id": "n1",
        "is_transaction": True,
        "amount": amt,
        "type": tx_type,
        "category": cat,
        "account": acc_name,
        "note": note,
        "date": iso_dt,
        "confidence": 0.96,
    }]
    return user_msg, json.dumps(ans, ensure_ascii=False)


def gen_noise(rng: random.Random, base_dt: datetime):
    dt = base_dt - timedelta(minutes=rng.randint(0, 60 * 24 * 10))
    pkg, title, body = rng.choice(NOISE_NOTIFS)
    user_msg = (
        f"{ctx_header(dt.strftime('%Y-%m-%d'))}\n\n"
        f"THÔNG BÁO:\n"
        f"[id=n1] app={pkg} | nhận lúc {dt.strftime('%Y-%m-%d %H:%M')} | {title} | {body}"
    )
    ans = [{
        "id": "n1",
        "is_transaction": False,
        "reason": "Không phải giao dịch biến động số dư",
    }]
    return user_msg, json.dumps(ans, ensure_ascii=False)


def gen_voice(rng: random.Random, base_dt: datetime):
    dt = base_dt - timedelta(minutes=rng.randint(0, 60 * 12))
    today_str = dt.strftime("%Y-%m-%d")
    now_str = dt.strftime("%Y-%m-%d %H:%M")
    iso_dt = dt.strftime("%Y-%m-%dT%H:%M")

    amt_choices = [
        (35000, "35k"), (45000, "45 nghìn"), (50000, "50 ngàn"),
        (120000, "120k"), (250000, "2 trăm rưỡi"), (500000, "500k"),
        (1200000, "1 triệu 2"), (15000000, "15 củ"),
    ]
    amt, amt_txt = rng.choice(amt_choices)
    if rng.random() < 0.75:
        tpl, cat, note = rng.choice(VOICE_EXPENSES)
        tx_type = "EXPENSE"
        amt, amt_txt = rng.choice(amt_choices[:6])
    else:
        tpl, cat, note = rng.choice(VOICE_INCOMES)
        tx_type = "INCOME"

    spoken = ("Mai ơi " if rng.random() < 0.5 else "") + tpl.format(amt_txt=amt_txt)
    acc = "Tiền mặt" if "tiền mặt" in spoken else ("Vietcombank *1234" if "VCB" in spoken else ("Techcombank *5678" if "Techcombank" in spoken else ("MoMo" if "MoMo" in spoken else "")))

    user_msg = (
        f"{ctx_header(today_str)}\n"
        f"BÂY GIỜ: {now_str}\n\n"
        f"Người dùng vừa NÓI với trợ lý Mai:\n\"{spoken}\""
    )
    ans = [{
        "id": "v1",
        "is_transaction": True,
        "amount": amt,
        "type": tx_type,
        "category": cat,
        "account": acc,
        "note": note,
        "date": iso_dt,
        "confidence": 0.92,
    }]
    return user_msg, json.dumps(ans, ensure_ascii=False)


def gen_ocr_bill(rng: random.Random, base_dt: datetime):
    dt = base_dt - timedelta(minutes=rng.randint(0, 60 * 24 * 5))
    today_str = dt.strftime("%Y-%m-%d")
    now_str = dt.strftime("%Y-%m-%d %H:%M")
    iso_dt = dt.strftime("%Y-%m-%dT%H:%M")

    p1 = rng.choice([25000, 35000, 45000, 60000])
    p2 = rng.choice([15000, 29000, 55000, 80000])
    total = p1 + p2
    shop, cat, note = rng.choice(MERCHANTS[:7])

    ocr_text = (
        f"{shop}\n"
        f"Ngay: {dt.strftime('%d/%m/%Y %H:%M')}\n"
        f"1. Mon A          {fmt_vnd(p1)}d\n"
        f"2. Mon B          {fmt_vnd(p2)}d\n"
        f"TONG CONG: {fmt_vnd(total)} VND\n"
        f"Tien khach dua: {fmt_vnd(total + 50000)} VND\n"
        f"Tien thoi lai: 50.000 VND"
    )
    user_msg = (
        f"{ctx_header(today_str)}\n"
        f"BÂY GIỜ: {now_str}\n\n"
        f"VĂN BẢN OCR ĐỌC TỪ ẢNH HOÁ ĐƠN / BIÊN LAI / LỊCH SỬ GIAO DỊCH:\n"
        f"{ocr_text}\n\n"
        f"Trích xuất giao dịch từ văn bản trên, đặt id lần lượt img1, img2... Nếu là hoá đơn nhiều món chỉ lấy 1 giao dịch TỔNG THANH TOÁN. Trả về mảng JSON."
    )
    ans = [{
        "id": "img1",
        "is_transaction": True,
        "amount": total,
        "type": "EXPENSE",
        "category": cat,
        "account": "",
        "note": note,
        "date": iso_dt,
        "confidence": 0.93,
    }]
    return user_msg, json.dumps(ans, ensure_ascii=False)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="spendy_train.jsonl")
    ap.add_argument("--count", type=int, default=1200)
    ap.add_argument("--seed", type=int, default=42)
    args = ap.parse_args()

    rng = random.Random(args.seed)
    base_dt = datetime(2026, 12, 3, 14, 30)

    with open(args.out, "w", encoding="utf-8") as f:
        for i in range(args.count):
            r = rng.random()
            if r < 0.40:
                u, a = gen_bank_tx(rng, base_dt)
            elif r < 0.60:
                u, a = gen_noise(rng, base_dt)
            elif r < 0.80:
                u, a = gen_voice(rng, base_dt)
            else:
                u, a = gen_ocr_bill(rng, base_dt)

            row = {
                "messages": [
                    {"role": "system", "content": SYSTEM_PROMPT},
                    {"role": "user", "content": u},
                    {"role": "assistant", "content": a},
                ]
            }
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    print(f"Đã tạo {args.count} mẫu huấn luyện tại {args.out}")


if __name__ == "__main__":
    main()
