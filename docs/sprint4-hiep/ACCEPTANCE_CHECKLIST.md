# Danh Mục Nghiệm Thu & Bàn Giao Cuối — Nguyễn Khoa Hiệp (U036)

Tài liệu này dùng để đối chiếu nhanh các đầu việc từ **Sprint 1 đến Sprint 4** do **Nguyễn Khoa Hiệp** phụ trách khi bảo vệ trước giảng viên và bàn giao cuối cùng.

---

## 1. BẢNG TRUY VẾT USER STORY (SPRINT 1 – SPRINT 4)

| Sprint | Mã Story | Mô tả ngắn | Cách chứng minh khi review |
| :---: | :---: | :--- | :--- |
| **Sprint 1** | **U012** | Smoke test nền tảng (đăng ký, OTP/email, workspace, project, Kanban, version conflict 409) | `node --test --test-name-pattern="Hiệp – U012" BackEnd/test/api.test.js` (**5 tests PASS**) |
| **Sprint 2** | **U016** | Thông báo & nhắc hạn (dedupeKey, notification prefs, `runDueReminders`, chống lỗi trùng 23505 Postgres) | `node --test --test-name-pattern="Hiệp – U016" BackEnd/test/api.test.js` (**8 tests PASS**) |
| **Sprint 2** | **U020** | Nhật ký hoạt động & xuất CSV (phân quyền dự án riêng, lọc ngày/loại, chống CSV formula injection) | `node --test --test-name-pattern="Hiệp – U020" BackEnd/test/api.test.js` (**10 tests PASS**) |
| **Sprint 3** | **U024** | Kiểm chứng tích hợp luồng AI & cộng tác (Planner $\rightarrow$ Kanban, Meeting action items, Grounded Q&A & refusal, draft ACL, fault tolerance 503, ACL revocation, version conflict 409) | `node --test --test-name-pattern="Hiệp – U024" BackEnd/test/api.test.js` (**7 tests PASS**) |
| **Sprint 4** | **U030** | Bảo mật & kiểm thử phân quyền ngăn lộ dữ liệu giữa nhóm (Cross-Workspace IDOR, System Admin ACL isolation, CSRF/Origin, NUL/UTF-16 guard, Logout session revocation) | `node --test --test-name-pattern="Hiệp – U030" BackEnd/test/api.test.js` (**5 tests PASS**) |
| **Sprint 4** | **U033** | Kiểm chứng Release Candidate (liveness `/health`, readiness `/health/ready`, error JSON sạch, RC configs) | `npm run validate:hiep-sprint4` (**3 tests PASS + 8/8 RC files**) |
| **Sprint 4** | **U036** | Nghiệm thu & bàn giao cuối (chốt minh chứng, kiểm tra tính toàn vẹn OpenAPI/ERD/manifest/docs) | `npm run validate:hiep-sprint4` (**10/10 handover files + JSON report**) |

**Tổng số kiểm thử tự động mang tên Hiệp:** `5 + 8 + 10 + 7 + 5 + 3 = 38` ca kiểm thử tích hợp API tự động.

---

## 2. CHECKLIST BÀN GIAO CUỐI CÙNG (U036)

### Đã hoàn tất & xác thực bằng lệnh tự động
- [x] **U012–U033 Test Suites:** 38/38 ca kiểm thử tích hợp chạy trên PostgreSQL nhúng + AIService thực tế đều đạt.
- [x] **Cấu hình phát hành RC (U033):** Đã kiểm tra hiện diện `Dockerfile`, `AIService/Dockerfile`, `docker-compose.yml`, `.env.docker.example`, `.dockerignore`, `render.yaml`, `vercel.json`, `docs/RELEASE_RUNBOOK.md`.
- [x] **Tài liệu thiết kế & vận hành (U036):** Đã kiểm tra hiện diện `docs/design/openapi.json`, `docs/design/ERD.md`, `docs/design/source-manifest.json`, `docs/design/INSTALL.md`, `docs/validation/SPRINT4_RUNBOOK.md`.
- [x] **Công cụ chạy kiểm chuẩn độc lập:** `node scripts/validation/hiep-qa-runner.mjs` và `npm run validate:hiep-sprint4`.

### Hạng mục phụ thuộc môi trường thật / người dùng thật (không ghi khống)
- [ ] Chạy `npm run validate:smoke -- --url https://<production-domain>` sau khi nhóm triển khai URL HTTPS thật.
- [ ] Tổng hợp kết quả UAT 6 người thật từ `npm run validate:uat` và xác nhận `npm run validate:release` đạt tất cả các gate trước khi gắn tag final.
