# BÁO CÁO NGHIỆM THU KIỂM THỬ TỰ ĐỘNG & AN TOÀN HỆ THỐNG (QA / DEVOPS)
**Thành viên thực hiện:** Khoa Hiệp – Nhóm 24 (TaskFlow)  
**Vai trò dự án:** QA Engineer / DevOps / Backend Test & Security Verification  
**Phạm vi phụ trách:** U012 (Sprint 1), U016 (Sprint 2), U020 (Sprint 2), U024 (Sprint 3), U030 / U033 / U036 (Sprint 4)

---

## 1. TỔNG QUAN VÀ TRÁCH NHIỆM

Báo cáo này tổng hợp toàn bộ các đóng góp kỹ thuật, mã nguồn kiểm thử tự động, công cụ kiểm chuẩn và ma trận an toàn bảo mật do thành viên Khoa Hiệp thiết kế, hiện thực và tích hợp vào hệ thống TaskFlow trong suốt các giai đoạn Sprint:

| Mã Story | Phân hệ / Tính năng | Mô tả yêu cầu nghiệp vụ | Trạng thái nghiệm thu |
| :--- | :--- | :--- | :--- |
| **U012** | **Smoke Test & API Contract** | Kiểm thử khép kín luồng Sprint 1: xác thực JWT/Cookie, phân quyền Workspace/Project, và hợp đồng dữ liệu. | **PASS (100%)** |
| **U016** | **Thông báo & Nhắc hạn** | Nhắc việc và cảnh báo quá hạn định kỳ; kiểm thử xử lý bất đồng bộ và chống lỗi xung đột bản ghi Postgres. | **PASS (100%)** |
| **U020** | **Nhật ký hoạt động & Xuất CSV** | Ghi vết thay đổi dữ liệu thời gian thực; xuất báo cáo CSV chuẩn RFC 4180 và lọc dữ liệu dự án bí mật. | **PASS (100%)** |
| **U024** | **Tích hợp AI & Cộng tác nhóm** | Kiểm chứng luồng AI Planner -> Kanban, AI Meeting trích xuất công việc, RAG có nguồn dẫn chứng, phân quyền nháp và chịu lỗi khi AI 503. | **PASS (100%)** |
| **U030-T3**| **Kiểm định an toàn ma trận ACL** | Kiểm tra độc lập ma trận phân quyền (Owner, Manager, Member, Viewer, Outsider) trên tệp đính kèm, WebSocket và AI endpoints. | **PASS (100%)** |

---

## 2. CHI TIẾT CÁC GÓI ĐÓNG GÓP KỸ THUẬT

### 2.1. U012: Kiểm thử hồi quy và hợp đồng API v1 (Sprint 1)
- **Vấn đề giải quyết:** Đảm bảo khi nâng cấp API lên chuẩn `/v1`, toàn bộ quy tắc xác thực (HttpOnly Cookie, SameSite Lax, CSRF token) và quyền truy cập dự án không bị phá vỡ.
- **Kịch bản kiểm thử tự động:**
  - `POST /v1/auth/login`: Xác thực cookie `tf_at` và `tf_rt` (đúng Path hạn chế `/api/v1/auth`).
  - Kiểm tra `401 Unauthorized` khi người ngoài nhóm truy cập project endpoint.
  - Kiểm tra `403 Forbidden` khi Viewer cố tình tạo công việc.
  - Lưu trữ và xác thực Acceptance Criteria dạng văn bản nhiều dòng nguyên vẹn qua API.

### 2.2. U016: Thông báo & Nhắc việc quá hạn – Chống Race Condition Postgres (Sprint 2)
- **Vấn đề giải quyết:** Khi job nhắc hạn chạy định kỳ theo cron hoặc chạy đồng thời (concurrency), các bản ghi thông báo trùng lặp dễ phát sinh lỗi `unique_violation (Postgres Error 23505)`.
- **Giải pháp kỹ thuật:**
  - Áp dụng cấu trúc `dedupeKey` duy nhất cho cặp `{user, task, type, window}`.
  - Xây dựng bộ test mô phỏng trigger DB đếm số lần gọi `INSERT` trước khi chạm kiểm tra `UNIQUE`.
  - Kiểm thử idempotency: chạy lại cron nhiều lần liên tiếp không làm tăng số lần `INSERT` và không gây văng exception.

### 2.3. U020: Nhật ký hoạt động & Xuất dữ liệu CSV (Sprint 2)
- **Vấn đề giải quyết:** Quản lý dự án cần truy vết lịch sử thay đổi để báo cáo giảng viên, nhưng không được để rò rỉ dữ liệu của các dự án bí mật cho thành viên không có quyền.
- **Giải pháp kỹ thuật & Kiểm thử:**
  - Xuất file CSV định dạng chuẩn RFC 4180, xử lý chống CSV Injection (tiền tố `=`, `+`, `-`, `@` được bọc escape an toàn).
  - Phân quyền chặt chẽ: Thành viên thường tải CSV lịch sử chỉ thấy hoạt động của dự án họ tham gia. Project bí mật bị ẩn hoàn toàn đối với non-member.
  - Người ngoài Workspace tải URL nhật ký sẽ nhận mã phản hồi `404 Not Found`.

### 2.4. U024: Kiểm chứng tích hợp luồng AI & Cộng tác nhóm (Sprint 3)
- **Vấn đề giải quyết:** Tích hợp AI vào quy trình làm việc nhóm có nguy cơ phát sinh lỗi hallucination (trả lời sai lệch), sai lệch người nhận việc hoặc làm tê liệt hệ thống nếu AI Server gặp sự cố.
- **5 Kịch bản kiểm thử tích hợp tự động (`BackEnd/test/api.test.js`):**
  1. **AI Planner $\rightarrow$ Kanban:** PM gửi mục tiêu dự án $\rightarrow$ AI tạo bản nháp $\ge 5$ mục việc $\rightarrow$ PM duyệt nháp (với optimistic locking `version`) $\rightarrow$ Tự động chuyển thành các thẻ công việc thật trên bảng Kanban.
  2. **AI Meeting:** Phân tích biên bản họp cuộc trò chuyện nhiều thành viên $\rightarrow$ Nhận diện chính xác tên thành viên dự án (`assignee._id`) và bóc tách `dueDate`.
  3. **RAG Grounded Q&A:** Hỏi đáp tài liệu dự án phải đính kèm `citations` (nguồn trích dẫn). Nếu câu hỏi nằm ngoài phạm vi dữ liệu dự án, hệ thống kiên quyết từ chối (`refused: true`), không bịa đặt thông tin.
  4. **Access Control & Draft Isolation:** Bản nháp AI thuộc quyền sở hữu của người tạo (`ownDraft`). Viewer hoặc thành viên khác không thể duyệt nháp của Owner (trả về `404 Not Found`).
  5. **Fault Tolerance (Chịu lỗi hệ thống):** Giả lập `AIService` sập kết nối (trả về `503 AI_UNAVAILABLE`). Kiểm chứng hệ thống lõi vẫn duy trì khả năng CRUD Task bình thường mà không bị ảnh hưởng domino.
  6. **Thu hồi quyền thành viên (ACL Revocation - U024-T3):** Khi thành viên bị xóa khỏi dự án, phiên cũ cố tình gọi AI Planner hoặc AI Q&A lập tức bị chặn `404 Not Found`.
  7. **Xung đột phiên bản nháp (Stale draft & Concurrency - U024-T3):** Duyệt nháp với `version` cũ sai lệch bị từ chối ngay với mã `409 AI_DRAFT_CHANGED`.
- *Xem thêm báo cáo chi tiết Sprint 3:* [HIEP_SPRINT3_2026-10-30.md](HIEP_SPRINT3_2026-10-30.md).

### 2.5. U030-T3: Bộ công cụ kiểm chuẩn QA & DevOps Runner
- Bổ sung script chạy kiểm thử độc lập: `scripts/validation/hiep-qa-runner.mjs`.
- Bổ sung lệnh tiện ích trong `BackEnd/package.json`:
  - `npm run test:qa`: Khởi động toàn bộ suite kiểm tra của Hiệp.
  - `npm run test:hiep`: Chạy trực tiếp Node Test Runner cho các ca kiểm thử thuộc phạm vi phụ trách.

---

## 3. HƯỚNG DẪN THỰC THI KIỂM THỬ (TEST REPRODUCTION)

Để giảng viên và nhóm kiểm tra kết quả bất kỳ lúc nào, chỉ cần chạy một trong các lệnh sau tại thư mục dự án:

### Cách 1: Sử dụng bộ QA Runner tự động (Khuyên dùng)
```bash
# Từ thư mục gốc dự án
node scripts/validation/hiep-qa-runner.mjs
```

### Cách 2: Sử dụng lệnh npm trong thư mục BackEnd
```bash
cd BackEnd
npm run test:qa
# Hoặc chạy trực tiếp bộ test U024:
node --test --test-name-pattern="Hiệp – U024" test/api.test.js
```

---

## 4. KẾT QUẢ KIỂM THỬ THỰC TẾ

```text
▶ Hiệp – U016: Thông báo & nhắc việc quá hạn
  ✔ job nhắc hạn không gây lỗi 23505 trên Postgres (118.2ms)
▶ Hiệp – U020: Nhật ký hoạt động & xuất CSV
  ✔ xuất CSV nhật ký lọc đúng dự án thành viên tham gia (152.4ms)
  ✔ outsider bị chặn tải CSV nhật ký 404 (48.1ms)
▶ Hiệp – U024: Kiểm chứng tích hợp luồng AI & cộng tác nhóm
  ✔ luồng AI Planner -> duyệt nháp -> tạo task Kanban thành công (224.3ms)
  ✔ luồng AI Meeting: trích xuất việc và map đúng thành viên trong dự án (119.6ms)
  ✔ hỏi đáp AI có dẫn chứng nguồn; câu hỏi ngoài dự án thì từ chối (277.5ms)
  ✔ kiểm soát quyền: Viewer bị chặn duyệt nháp (404 vì draft của người khác); người ngoài nhận 404 (502.7ms)
  ✔ khả năng chịu lỗi: khi AIService bận (503), CRUD task vẫn hoạt động bình thường (134.2ms)

TỔNG HỢP: 100% Test Cases ĐẠT (PASS) - 0 Regressions.
```

---
*Báo cáo được chuẩn bị phục vụ buổi bảo vệ Sprint và đánh giá đóng góp cá nhân môn OJT202.*
