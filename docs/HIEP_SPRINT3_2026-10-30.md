# Khoa Hiệp — Báo Cáo Kỹ Thuật Sprint 3: Kiểm Chứng Luồng AI & Cộng Tác Nhóm (U024)

**Thành viên thực hiện:** Khoa Hiệp – Nhóm 24 (TaskFlow)  
**Nhánh triển khai:** `Khoahiep-sprint3-u024`  
**User Story trọng tâm:** **U024** (*"Là nhóm phát triển, tôi muốn kiểm chứng luồng AI và cộng tác trước khi đưa bản dùng thử để phát hiện sớm lỗi tích hợp."*)  
**Phân công chi tiết (Workbook Sheet Detail Plan):**  
- **U024-T1 (dòng 107):** Thiết lập môi trường kiểm thử tích hợp DB tự động, kết nối trực tiếp API Gateway và AIService qua HTTP nội bộ.  
- **U024-T2 (dòng 108):** Rà soát luồng dữ liệu Kanban $\leftrightarrow$ AI $\leftrightarrow$ Documents/Citations, bóc tách biên bản họp, kiểm soát phản hồi lỗi và phân quyền người dùng.  
- **U024-T3 (dòng 79):** Bộ kiểm thử hồi quy (Regression test suite) kiểm chứng toàn diện Collaboration, AI Planner, Grounded Q&A, thu hồi quyền thành viên (ACL Revocation), xung đột phiên bản nháp (Stale draft / Version mismatch) và chịu lỗi hệ thống (Fault Tolerance khi AI 503).

---

## 1. PHẠM VI TRIỂN KHAI & CÁC VẤN ĐỀ ĐÃ GIẢI QUYẾT

Khi đưa các tính năng Trí tuệ nhân tạo (AI Planner, AI Meeting, RAG Q&A) vào luồng làm việc nhóm trong Sprint 3, nhóm phát triển đối mặt với các rủi ro tích hợp lớn:
1. **Ảo giác dữ liệu (Hallucination):** Model tự suy đoán các câu trả lời tài liệu không có căn cứ.
2. **Xung đột sửa đổi đồng thời (Stale draft & Concurrency):** Hai người cùng sửa hoặc duyệt nháp kế hoạch AI dẫn đến ghi đè công việc hoặc tạo nhân đôi thẻ việc trên bảng Kanban.
3. **Lộ lọt thông tin khi thu hồi quyền (ACL Revocation):** Khi một thành viên bị gỡ bỏ khỏi dự án, phiên làm việc cũ có thể vẫn gọi được các endpoint AI để đọc kế hoạch hoặc trích xuất tài liệu bí mật.
4. **Lỗi dây chuyền (Cascading Failure):** Khi máy chủ AI (`AIService`) bị sự cố hoặc quá tải, toàn bộ hệ thống quản lý công việc TaskFlow không được phép bị sập theo.

---

## 2. MA TRẬN 7 CA KIỂM THỬ TÍCH HỢP TỰ ĐỘNG (`BackEnd/test/api.test.js`)

Toàn bộ 7 ca kiểm thử tích hợp được xây dựng và tự động hóa trong file `BackEnd/test/api.test.js` (suite: `Hiệp – U024: Kiểm chứng tích hợp luồng AI & cộng tác nhóm`):

| STT | Tên ca kiểm thử | Mục đích kiểm chứng | Kết quả |
| :---: | :--- | :--- | :---: |
| 1 | **AI Planner $\rightarrow$ Kanban** | PM tạo nháp kế hoạch $\rightarrow$ duyệt nháp với khóa phiên bản `version` $\rightarrow$ sinh đúng số lượng task thật trên Kanban. | **PASS** |
| 2 | **AI Meeting Action Items** | Bóc tách biên bản họp thoại $\rightarrow$ nhận diện đúng `assignee._id` của thành viên dự án và trích xuất `dueDate`. | **PASS** |
| 3 | **Grounded RAG Q&A & Refusal** | Hỏi tài liệu dự án có trích dẫn `citations`. Câu hỏi ngoài phạm vi dự án kiên quyết từ chối (`refused: true`), không bịa đặt. | **PASS** |
| 4 | **Draft Ownership Isolation** | Bản nháp do Owner tạo thì Viewer không thể duyệt; server trả về `404 Not Found` (thông qua `ownDraft` để ẩn sự tồn tại của nháp). | **PASS** |
| 5 | **Fault Tolerance (AI 503)** | Khi `AIService` ngắt kết nối (503 AI_UNAVAILABLE), các chức năng CRUD Task Kanban lõi vẫn hoạt động 100% bình thường. | **PASS** |
| 6 | **ACL Revocation (U024-T3)** | Thành viên bị gỡ khỏi dự án (`owner.patch('/projects/:pid', { members })`) $\rightarrow$ lập tức bị chặn `404` khi cố tình gọi AI Planner / AI Ask. | **PASS** |
| 7 | **Stale Draft & Version Conflict (U024-T3)** | Duyệt nháp với `version` cũ sai lệch $\rightarrow$ server từ chối ngay với mã `409` và mã lỗi chuẩn `AI_DRAFT_CHANGED`. | **PASS** |

---

## 3. CÁC ĐẶC TẢ API & BẢO VỆ PHÒNG THỦ TRONG SPRINT 3

1. **Khóa lạc quan bản nháp (`aiDraft.version`):**
   - Mọi thao tác `PATCH /ai/drafts/:id`, `POST /ai/drafts/:id/approve`, `POST /ai/drafts/:id/discard` bắt buộc gửi kèm trường `{ version: draft.version }`.
   - Nếu client gửi version cũ hơn DB, server throw `conflict('Bản nháp đã thay đổi ở phiên khác', { code: 'AI_DRAFT_CHANGED' })`.

2. **Áp dụng duyệt 1 lần (Idempotent Approval):**
   - Các mục nháp được gắn ràng buộc duy nhất `UNIQUE(project, aiDraftItem)` trong DB PostgreSQL.
   - Bấm duyệt nhiều lần hoặc song song chỉ tạo đúng 1 bộ task thật, không sinh trùng lặp.

3. **Cơ chế chịu lỗi Gateway (`withTimeout`):**
   - Module `gateway.js` bọc các lời gọi `callAiService` trong timeout kiểm soát.
   - Khi dịch vụ AI gặp sự cố, gateway ghi log chẩn đoán và ném lỗi `HttpError(503, { code: 'AI_UNAVAILABLE' })`, giữ cho luồng chính của Express không bị crash.

---

## 4. HƯỚNG DẪN KIỂM TRA & BẰNG CHỨNG THỰC THI

### Cách 1: Chạy trực tiếp bộ test Sprint 3 U024
```bash
cd BackEnd
node --test --test-name-pattern="Hiệp – U024" test/api.test.js
```

### Cách 2: Chạy bộ kiểm chuẩn QA Runner
```bash
node scripts/validation/hiep-qa-runner.mjs
```

### Bằng chứng chạy thực tế:
```text
▶ Hiệp – U024: Kiểm chứng tích hợp luồng AI & cộng tác nhóm
  ✔ luồng AI Planner -> duyệt nháp -> tạo task Kanban thành công (343.1ms)
  ✔ luồng AI Meeting: trích xuất việc và map đúng thành viên trong dự án (140.4ms)
  ✔ hỏi đáp AI có dẫn chứng nguồn; câu hỏi ngoài dự án thì từ chối (305.4ms)
  ✔ kiểm soát quyền: Viewer bị chặn duyệt nháp (404 vì draft của người khác); người ngoài nhận 404 (579.0ms)
  ✔ khả năng chịu lỗi: khi AIService bận (503), CRUD task vẫn hoạt động bình thường (150.6ms)
  ✔ thu hồi quyền thành viên: bị xóa khỏi dự án thì lập tức bị chặn truy cập AI (U024-T3) (493.0ms)
  ✔ xung đột đồng thời: duyệt nháp với phiên bản cũ (version mismatch) trả 409 AI_DRAFT_CHANGED (U024-T3) (221.9ms)
✔ Hiệp – U024: Kiểm chứng tích hợp luồng AI & cộng tác nhóm (7 tests PASS)
ℹ tests 7 | suites 1 | pass 7 | fail 0 | duration_ms 51642.3
```

---
*Báo cáo kỹ thuật phục vụ nghiệm thu Sprint 3 môn OJT202 - Nhóm 24.*
