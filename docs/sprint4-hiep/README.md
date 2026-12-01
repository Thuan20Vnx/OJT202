# Sprint 4 — Nguyễn Khoa Hiệp (U030, U033, U036)

**Thành viên phụ trách:** Nguyễn Khoa Hiệp – Nhóm 24 (TaskFlow)  
**Nhánh triển khai:** `Khoahiep-sprint4-u030-u033-u036`  
**Phạm vi User Story Sprint 4:**
- **U030:** *"Là nhóm phát triển, tôi muốn bảo mật và kiểm thử phân quyền để ngăn lộ dữ liệu giữa nhóm."*
- **U033:** *"Là nhóm phát triển, tôi muốn triển khai bản release candidate để UAT và đo hiệu năng trên môi trường gần nghiệm thu."*
- **U036:** *"Là nhóm phát triển, tôi muốn nghiệm thu và bàn giao cuối để chốt đủ minh chứng và hạng mục còn lại."*

---

## 1. TỔNG HỢP SẢN PHẨM BÀN GIAO SPRINT 4

| Mã Story | Nội dung kỹ thuật đã hiện thực & kiểm chứng | Tệp mã nguồn / Công cụ | Trạng thái cục bộ |
| :--- | :--- | :--- | :---: |
| **U030** | Bộ 5 ca kiểm thử bảo mật độc lập: cô lập chéo giữa các nhóm (Cross-Workspace & IDOR trả `404`), cô lập System Admin ngoài dự án, chặn CSRF & Origin giả mạo (`403`), chặn NUL byte (`%00`) / UTF-16 lỗi (`400`), thu hồi phiên ngay khi đăng xuất (`401`). | `BackEnd/test/api.test.js` (`Hiệp – U030`) | **PASS (5/5)** |
| **U033** | Bộ 3 ca kiểm thử Release Candidate: liveness `/api/health` & `/api/v1/health`, readiness `/api/health/ready` kiểm tra PostgreSQL với `Cache-Control: no-store`, endpoint không tồn tại trả JSON sạch không lộ HTML/stacktrace, kiểm tra cấu hình giới hạn upload/token/throttle an toàn; đối chiếu 8 tệp cấu hình phát hành (Docker/Render/Vercel/Runbook). | `BackEnd/test/api.test.js` (`Hiệp – U033`), `scripts/validation/hiep-sprint4-rc-check.mjs` | **PASS (3/3 & 8/8 tệp)** |
| **U036** | Công cụ kiểm chuẩn hồ sơ nghiệm thu tự động (`npm run validate:hiep-sprint4`): kiểm tra đầy đủ 10 tệp bàn giao (OpenAPI, ERD, manifest, runbook, security matrix, release gate), sinh báo cáo JSON gắn `revision` + `sourceHash`, và lập danh mục nghiệm thu bàn giao cuối. | `scripts/validation/hiep-sprint4-rc-check.mjs`, `docs/sprint4-hiep/ACCEPTANCE_CHECKLIST.md` | **READY (Local)** |

---

## 2. CHI TIẾT CÁC CA KIỂM THỬ MỚI BỔ SUNG

### 2.1. U030 — Bảo mật & Kiểm thử phân quyền ngăn lộ dữ liệu giữa nhóm
1. **Cross-Workspace & IDOR Isolation (2 chiều):** Tạo 2 workspace & project hoàn toàn tách biệt (Nhóm A và Nhóm B). Owner Nhóm A thử đọc/sửa project, task, document, AI sources của Nhóm B đều nhận `404 Not Found`; chiều ngược lại User Nhóm B truy cập tài nguyên Nhóm A cũng nhận `404`.
2. **System Admin Isolation:** Tài khoản `admin@taskflow.local` nếu không được thêm làm thành viên trong workspace/project riêng thì không đọc được project, task, activity log hay AI sources của nhóm đó (`404`).
3. **CSRF & Untrusted Origin:** Request ghi (`POST`) thiếu header `x-taskflow: 1` hoặc mang `origin: https://evil-attacker.invalid` đều bị từ chối `403` trước khi chạm DB.
4. **PostgreSQL Injection / NUL & Surrogate Guard:** Đường dẫn hoặc query chứa `%00` hoặc UTF-16 surrogate lẻ (`%D800`) bị chặn ở middleware tầng API với mã `400`, tránh lỗi 500 từ PostgreSQL.
5. **Session Revocation on Logout:** Sau `POST /auth/logout`, việc phát lại cookie cũ tới `GET /me` và `POST /auth/refresh` đều bị chặn `401`.

### 2.2. U033 — Kiểm chứng Release Candidate (Healthcheck, Readiness & Artifacts)
1. **Liveness & Readiness:** Kiểm tra cả `/api` và `/api/v1` đối với `/health` và `/health/ready`: trả về `200`, `Cache-Control: no-store`, `db: 'up'`, `dbLatencyMs >= 0`, có trường `build`.
2. **Error Surface Safety:** Route API không tồn tại trả `401` (ẩn danh) hoặc `404` (đã đăng nhập) dưới dạng `application/json`, không rò rỉ HTML hay `stack`.
3. **RC Deployment Artifacts (8/8 tệp):** `Dockerfile`, `AIService/Dockerfile`, `docker-compose.yml`, `.env.docker.example`, `.dockerignore`, `render.yaml`, `vercel.json`, `docs/RELEASE_RUNBOOK.md`.

### 2.3. U036 — Chốt hồ sơ bàn giao & Hạng mục cần môi trường thật
- **Đã đạt trên môi trường cục bộ:** Toàn bộ kiểm thử U012, U016, U020, U024, U030, U033 đều đạt (100% pass). Bộ kiểm chuẩn `npm run validate:hiep-sprint4` kiểm tra toàn vẹn các tệp bàn giao (10/10 tệp) và xuất báo cáo JSON tại `.data/sprint4-hiep/rc-acceptance-*.json`.
- **Hạng mục cần môi trường/người thật (giữ trạng thái chờ theo nguyên tắc trung thực):**
  - Chạy `npm run validate:smoke -- --url https://<origin>` trên URL HTTPS thật sau khi deploy Render/Vercel/Docker (U033).
  - Hoàn tất ghi nhận phiếu quan sát UAT 6 người dùng thật (U032) và ký chốt `validate:release` trên commit sạch trước khi gắn tag final (U036).

---

## 3. HƯỚNG DẪN CHẠY LẠI KIỂM CHỨNG

Từ thư mục gốc dự án:

```powershell
# Chạy công cụ kiểm chuẩn tổng hợp Sprint 4 của Hiệp (U030, U033, U036)
npm run validate:hiep-sprint4

# Hoặc chạy toàn bộ 36 ca kiểm thử thuộc phạm vi của Hiệp (Sprint 1 -> Sprint 4)
node scripts/validation/hiep-qa-runner.mjs
```

Kết quả chạy thực tế `npm run validate:hiep-sprint4`:
- `[U033] Release Candidate Artifacts: 8/8 tệp hợp lệ`
- `[U036] Handover & Evidence Files  : 10/10 tệp hợp lệ`
- `▶ Hiệp – U030`: **5/5 PASS**
- `▶ Hiệp – U033`: **3/3 PASS**
- Tổng kết kiểm thử U030 + U033: **8/8 PASS (0 fail)**.
