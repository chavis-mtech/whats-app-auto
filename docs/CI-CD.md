# CI/CD

## CI (`.github/workflows/ci.yml`)
รันอัตโนมัติเมื่อ push เข้า `main`, เปิด/อัปเดต Pull Request หรือกด Run workflow เอง

| Job | ทำอะไร |
| --- | --- |
| `verify` (Windows) | `npm ci` → `npm run build` → ติดตั้ง Chromium → `npm test` (อัปโหลด diagnostics เมื่อล้มเหลว) |
| `audit` (Linux) | `npm audit --omit=dev --audit-level=moderate` |
| `ci-ok` | สรุปผล ใช้ชื่อ **CI passed** เป็น required check เดียวใน branch protection |

ต้องใช้ Windows เพราะแอปเป็น win-x64 และบางเทสต์เรียก PowerShell (บน macOS/Linux เทสต์ `api-ui` จะล้มด้วย `spawn powershell.exe ENOENT` ซึ่งเป็นเรื่องปกติ)

คอมมิตใหม่บน branch/PR เดิมจะยกเลิกการรันเก่าอัตโนมัติ

## Release (`.github/workflows/release.yml`)
ออกเวอร์ชันใหม่:

```bash
# 1) แก้ "version" ใน package.json (และ default ใน scripts/release.ps1 ถ้าต้องการ) แล้ว commit/push
git tag v1.0.6
git push origin v1.0.6
```

Workflow จะ:
1. ตรวจว่า tag ตรงกับ `package.json` (ไม่ตรง = ล้มทันที)
2. build + test + audit
3. รัน `scripts/release.ps1` สร้าง `WhatsAppAuto-<version>-win-x64.zip` พร้อม `.sha256` (ตรวจ checksum ซ้ำ)
4. สร้าง GitHub Release พร้อม release notes อัตโนมัติและแนบไฟล์ทั้งสอง

Job `publish` เป็นตัวเดียวที่มีสิทธิ์ `contents: write` ส่วน job build/test ใช้สิทธิ์อ่านอย่างเดียว

ทดลอง build โดยไม่ publish: Actions → Release → **Run workflow** แล้วดาวน์โหลด ZIP จาก Artifacts (เก็บ 30 วัน)

## Dependabot
`.github/dependabot.yml` เปิด PR อัปเดต npm และ GitHub Actions รายสัปดาห์ (Actions ถูกล็อกด้วย commit SHA; Dependabot จะอัปเดต SHA ให้)

## ตั้งค่าครั้งเดียวบน GitHub
1. Settings → Branches → เพิ่ม rule สำหรับ `main` และ require status check **CI passed**
2. Settings → Actions → General → Workflow permissions: ปล่อยเป็น *Read repository contents* ก็พอ (release job ขอสิทธิ์เขียนเองในไฟล์)
