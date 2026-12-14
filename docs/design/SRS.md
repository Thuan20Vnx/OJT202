# TaskFlow — đặc tả sản phẩm đang triển khai

Version nền 2026-10-30; review storage/quyền và ERD ngày 07/11/2026 theo Sprint 4 của Lộc. Đối chiếu lại ngày 29/11/2026 với mã nguồn local và bản kế hoạch `DN26_CPL_Mock_Project_Nhom24 (3).xlsx`; bổ sung phần Hoàng Anh Sprint 2 theo `TaskFlow_Nhom24_SuaLoiNgay.xlsx`. Đây không phải biên bản nghiệm thu release. Hash source frontend/backend/AI/shared và Prisma: [manifest](source-manifest.json); tái sinh bằng `node scripts/generate-contract-docs.mjs`.

## Người dùng và quy trình

Nhóm phát triển phần mềm khoảng 5–20 người cần giao việc, chia trách nhiệm coding/testing/database, theo dõi tiến độ, effort và các vấn đề gây trễ. Người dùng mục tiêu là PM, developer, tester và bên theo dõi dự án. Chức danh chuyên môn tách khỏi quyền truy cập PM/Member/Viewer; một người có thể có quyền khác nhau ở hai dự án. Workspace tách nhóm; project private yêu cầu cả workspace membership và project membership. Workspace Owner/Admin không tự có quyền đọc tất cả project. Người tạo dự án trở thành PM. System Admin quản tài khoản và audit, không được mặc định đọc nội dung dự án.

Phần bổ sung 03/11/2026: [phạm vi, công thức effort/workload, tiêu chí và kịch bản demo](../TEAM_DELIVERY_2026-11-03.md). Ngoài phạm vi: tính lương, ERP, timesheet để tính phí, đồng bộ Google/Outlook Calendar, video call, kiểm tra xung đột phòng họp và tự đánh giá hiệu suất cá nhân bằng giờ làm.

Đăng ký → xác minh email → đăng nhập → workspace → project → tạo/giao task → bắt đầu → gửi Review → PM duyệt Done → dashboard/báo cáo. Lỗi mạng hoặc xung đột cần giữ nội dung đang nhập để người dùng quyết định tải lại. Cập nhật 30/10: task có bắt đầu/kết thúc kế hoạch và bắt đầu/kết thúc thực tế; [quy tắc ngày và migration](../TASK_DATES_2026-10-30.md).

## Yêu cầu chức năng và tiêu chí kiểm tra

| Story | Hành vi thực tế | Điều kiện nghiệm thu kỹ thuật |
| --- | --- | --- |
| U002/U004 | React Router, JS/TS hỗn hợp, API cookie có refresh; protected routes/logout | Build, lint, typecheck; refresh lỗi 503 không làm mất phiên; 401 thật kết thúc phiên |
| U003/U005 | Xác minh email, recovery và hồ sơ | Token một lần/hết hạn; recovery không lộ email; production SMTP TLS |
| U006–U008 | Workspace, lời mời, PM/Member/Viewer, archive | Đoán ID trả 404; Viewer không nâng quyền; không gỡ PM cuối khi chưa chuyển giao |
| U009/U010 | Form/drawer, Kanban kéo thả và nút bàn phím | Version bắt buộc khi sửa; 409 giữ draft; rollback không làm mất thẻ khác; Member không tự duyệt Done |
| U011 | My Tasks lọc người nhận/status/priority/hạn/project/search | Search debounce 300ms; phân trang 10/20/50; filter reset về trang 1; lỗi khác với kết quả rỗng |
| U013/U014 | Subtask/checklist, thread bình luận và @mention | Chỉ người trong project được nhắc; tác giả sửa/xóa; Ctrl+Enter gửi; lỗi giữ nội dung; không gửi lặp |
| U015 | Tài liệu text có revisions; upload/download PDF/TXT/PNG/JPG/DOCX/XLSX/PPTX/ZIP | ≤10MB/tệp, kiểm MIME/chữ ký và cấu trúc Office/ZIP, UTF-8 với TXT; PATCH bắt buộc version, 409 giữ nội dung; proxy kiểm quyền mỗi lần; Office/ZIP là tệp đính kèm, không tuyên bố được đọc vào Q&A; không OCR |
| U016/U017 | Notification dedupe, Socket.io room theo quyền | Khởi tạo prefs đồng thời không xung đột; đọc đồng bộ nhiều tab; badge theo workspace và quyền hiện tại; reconnect resync; offline báo ngay, có refresh 30 giây khi tab hiện |
| U018/U019 | Calendar/dependencies, overview và workload | Không self-link/cross-project/chu trình kể cả hai request đồng thời; dependency lặp không tăng version; Blocked suy ra và realtime cập nhật. Overview tính tải tuần hiện tại. Tải workspace xếp effort task lá theo tuần đến hạn: chỉ tuần hiện tại cộng tồn quá hạn, tuần tương lai không nhận lại tồn cũ. Tuần đã qua hiển thị ước lượng theo kế hoạch hiện đang lưu (gồm Done) và nhật ký đúng tuần, không tuyên bố khôi phục lịch sử phân công. Danh sách chỉ gồm việc tính tải hoặc có nhật ký tuần đó; tách thiếu estimate/deadline; capacity workspace/user/week, phân biệt nguồn tuần/mặc định, 0 hợp lệ, CAS và audit |
| U020 | Activity và CSV | Cùng ACL/bộ lọc ngày; phân trang ổn định; whitelist cột và chống ô công thức; vượt 10.000 dòng yêu cầu thu hẹp bộ lọc, không cắt dữ liệu âm thầm; audit chỉ đọc |
| U021/U022 | AI preview/edit/approve, report draft/source/history | Không tạo task trước duyệt; approve lặp không trùng; số liệu report từ DB; nguồn đổi báo stale; báo cáo đã chia sẻ không sửa được; lỗi lịch sử có Thử lại |
| U023/U025 | Quota, Q&A một project có citations | ACL trước/sau AI; AI của nhóm yêu cầu quyền ghi, Viewer/Giảng viên có thể hỏi qua agent bằng token của mình và lưu lịch sử riêng; retrieval lỗi báo lỗi; thiếu chứng cứ từ chối; không giả index nền |
| U026 | Rủi ro theo quy tắc | Quá hạn/blocked/overload từ DB; nguồn overload chỉ gồm phần việc còn giờ của người đang được cảnh báo. AI chỉ diễn giải; PM/Member của dự án active mới được gọi, kiểm lại quyền sau AI; Viewer/archive vẫn đọc giải thích theo luật |
| U028 (Should) | Admin account lock/audit đã có code | Không tự cấp admin; phiên đang mở bị chặn; không API đọc project của người khác |
| U029/U031/U032 | Đo AI, tải, khả năng truy cập và UAT | Báo số thực đo với mẫu số, build/model/dataset; không dùng test code thay người dùng thử |
| U034 | Tài liệu cài đặt, ERD/API/quyền/workflow | Đối chiếu source manifest; người khác cài sạch và reviewer xác nhận riêng |

## Ma trận quyền

| Thao tác | Workspace Owner/Admin | Project PM | Project Member | Project Viewer |
| --- | --- | --- | --- | --- |
| Tạo project | Có | Theo workspace role | Theo workspace role | Không |
| Đọc project/task/file/citation | Chỉ khi thuộc project | Có | Có | Có |
| Tạo/sửa nội dung/giao/xóa task | Theo project role | Có | Không | Không |
| Đổi trạng thái/remainingHours | Theo project role | Có | Chỉ task được giao, chưa Done | Không |
| Duyệt Done/mở lại Done | Theo project role | Có | Không | Không |
| Comment/upload/document | Theo project role | Có | Có | Viewer không ghi; Giảng viên được bình luận khi dự án active |
| Sửa/xóa comment | Chỉ comment của mình | Chỉ comment của mình | Chỉ comment của mình | Không |
| AI planner/apply/report publish | Theo project role | Có | Không | Không |
| Q&A phát sinh lượt AI | Theo project role | Có | Có | Không |
| Q&A qua agent của người dùng | Theo project role | Có | Có | Có, chỉ lịch sử riêng và nguồn được phép đọc |
| Sửa weeklyHours | Owner: mọi membership; Admin: Member/Viewer | Chỉ nếu có quyền workspace phù hợp | Không | Không |
| Sửa giờ khả dụng một tuần | Tự sửa; Owner sửa mọi người, Admin sửa Member/Viewer; chỉ tuần được chọn, version bắt buộc | Tự sửa hoặc sửa Workspace Member cùng dự án đang hoạt động; Workspace Viewer không được sửa | Tự sửa nếu workspace role từ Member trở lên | Không |
| Thay workspace Owner/Admin | Chỉ Owner | Theo workspace role | Không | Không |

Dự án archived: chỉ đọc. Restore có kiểm tra riêng tại API project; không suy luận quyền restore từ `canManage` (false khi archived). Workspace Viewer luôn là project Viewer. Quyền cuối cùng do backend quyết định, UI chỉ hỗ trợ trải nghiệm.

`Membership.weeklyHours` là mặc định. `WeeklyCapacity` khóa theo workspace/user/thứ Hai (DATE), override 0–80 giờ, giữ mặc định cho tuần chưa cấu hình. Mốc tải tuần dùng Asia/Ho_Chi_Minh thống nhất cho cả dự án. Chỉ dữ liệu project đang được phép đọc được cộng vào tải, không tổng hợp ngầm project private khác. Xóa task qua UI luôn có preview task cha/con, dependency và tệp giữ lại; token preview được kiểm tra trong transaction trước khi soft-delete.

## Trạng thái task

```mermaid
stateDiagram-v2
  [*] --> todo
  todo --> in_progress: Member được giao / PM
  in_progress --> review: Member được giao / PM
  review --> in_progress: Member được giao / PM
  in_progress --> todo: Member được giao / PM
  review --> done: PM duyệt
  done --> todo: PM mở lại
```

PM có thể đưa task về todo/in_progress/review; chỉ thêm Done từ Review (hoặc giữ Done). Done đặt completedAt; mở lại xóa completedAt. Mỗi cập nhật tăng version. Soft-delete đặt deletedAt, ẩn khỏi task/comment/AI/metrics; không có giao diện restore task.

## Kiến trúc và quyết định kỹ thuật

- Kế hoạch AI mới dùng `hoursPerPerson` cho cả thời hạn kế hoạch: ngân sách tổng = `people × hoursPerPerson` (tối đa 5000 giờ). PM phải chọn người nhận hợp lệ và tổng giờ được giao cho từng người không được vượt giới hạn cá nhân khi duyệt; UI hiển thị phân bổ để kiểm tra. Giờ khả dụng tuần là chỉ số riêng. Bản nháp/API cũ chỉ có `maxHours` vẫn giữ nghĩa tổng ngân sách. Agent và AI nhóm dùng cùng quy tắc; kết quả là nháp, không tự phân công hay bảo đảm cân bằng tải.
- Form tạo việc giữ tiến trình tạo việc con nếu bước sau bị từ chối: thử lại tiếp tục phần chưa xác nhận thành công, không tạo lại việc chính hoặc việc con đã xác nhận. Nếu lỗi mạng/5xx khiến kết quả chưa xác định, form giữ nội dung và yêu cầu kiểm tra công việc trước khi tạo lại, không tự gửi lại POST. Lỗi tải tệp nêu rõ mã việc đã tạo để người dùng tải lại trong chi tiết.

- FrontEnd React 18/Vite; TypeScript entry, component JS/JSX vẫn tồn tại, `checkJs=false`. Chưa coi là toàn bộ ứng dụng TypeScript.
- Backend Express/Prisma/PostgreSQL; UUID nội bộ `id` serialize thành `_id` cho UI. Socket.io theo user/project room. Xem [ERD](ERD.md) cho 38 model và FK thật (tái sinh ngày 29/11/2026, gồm 4 bảng Agent MCP).
- Upload lưu filesystem private trong UPLOAD_DIR hoặc Supabase Storage private khi cấu hình SUPABASE_URL/SUPABASE_SERVICE_KEY. Tải qua API kiểm quyền; sau khi chờ storage phải kiểm lại phiên và quyền trước khi trả byte/nội dung. Upload kiểm lại phiên/quyền trong transaction, xóa object vừa ghi nếu transaction bị từ chối. Backup phải gồm DB và nơi lưu object đang dùng.
- Hook useLoad cô lập state theo dependency scope, bỏ response cũ, resync khi quyền đổi/kết nối lại. Chưa dùng thư viện query cache tập trung; không tuyên bố đã có distributed cache.
- Q&A thu nguồn trực tiếp từ task/comment/text document, so fingerprint trước/sau AI; chưa có embeddings/chunks/vector index hay SQL intent chuyên dụng. `/ai/sources` là thống kê nhỏ để UI không tải hết task chỉ để đếm.
- AIService dùng chuỗi nhà cung cấp theo `AI_PROVIDER_ORDER` (mặc định Gemini → Groq → OpenRouter → Ollama), chỉ những cái có khóa/model mới được bật; lỗi hoặc hết hạn mức thì chuyển sang cái kế. Không cấu hình gì thì dùng AI nội bộ theo quy tắc. Nội dung dự án đã lọc quyền được gửi tới mọi nhà cung cấp có khóa. Kết quả offline không chứng minh chất lượng, độ trễ hay chi phí của nhà cung cấp thật.
- Agent MCP (gói `mcp/`): người dùng chạy runner trên máy, web giao ba loại việc cố định (lập kế hoạch, hỏi đáp, biên bản họp) cho Claude Code/Codex/Antigravity của chính họ. Hỏi đáp ưu tiên agent sẵn sàng; nếu không có agent, người có quyền ghi có thể gửi qua AI của nhóm khi tính năng được bật. Viewer/Giảng viên chỉ hỏi qua agent bằng quyền của mình. Agent đọc và ghi qua `/api/mcp` bằng token `tfp_…` chỉ lưu hash, mang đúng quyền project của người tạo, không thay được cookie và ngược lại. Agent chỉ gửi bản nháp, báo cáo, câu trả lời và chuyển trạng thái theo luật như trên web; tạo việc vẫn do PM duyệt. Token bị thu hồi khi hết hạn, khi người dùng thu hồi, khi đặt lại hoặc đổi mật khẩu, khi System Admin khóa hoặc buộc đăng xuất; mở khóa không làm token cũ có hiệu lực lại. Đăng xuất thường không thu hồi token.
- Health `/api/health` xác nhận HTTP process; `/api/health/ready` kiểm database trước khi báo sẵn sàng. Readiness không xác nhận provider AI hay dịch vụ email bên ngoài.

## Yêu cầu phi chức năng và giới hạn

Cookie HttpOnly/SameSite; Secure ở production, CORS allowlist, header `x-taskflow: 1` cho ghi, CSRF guard, rate limit và validation. Secret ở .env ngoài Git. Không log secret. File download kiểm lại membership, không hứa thu hồi byte đã tải trước đó.

Danh sách My Tasks/documents phân trang; lịch sử AI giới hạn 10/20. Kanban vẫn tải cả board; retrieval/overview vẫn có truy vấn theo toàn project. [Bằng chứng U031 của Thuận](../sprint4-thuan/README.md) ghi nhận tải 50 user/10.000 task trên build ngày 18–19/11 và các giới hạn phép đo. Không coi đó là đo lại trên build hiện tại hoặc chứng minh phiên tải liên tục 10 phút. Phần Như ngày 29/11 kiểm lại My Tasks 10.000 task, mỗi trang 20 dòng và hai trang liên tiếp trên Edge; đây là kiểm tra giao diện. Chỉ bổ sung virtual list khi có số đo cho thấy cần.

Mục tiêu UAT ≥27/30, AI đúng ≥32/40, refusal ≥9/10, citation ≥90%, không rò rỉ trong 20 ca là ngưỡng của kế hoạch; xem [quy trình đánh giá và UAT](../validation/SPRINT4_RUNBOOK.md). Không công bố đạt trước khi chạy đúng bộ đề và chấm độc lập.
## Bổ sung hợp đồng Sprint 3 ngày 06/11/2026

U022 lưu kỳ báo cáo mới dưới dạng `[period_start, period_end)`, UTC, theo `project.timezone` (mặc định `Asia/Ho_Chi_Minh`, PM có thể sửa bằng IANA timezone hợp lệ). UI chọn đến hết ngày và chuyển thành nửa đêm ngày tiếp theo theo lịch địa phương, kể cả ngày DST 23/25 giờ. Alias `from/to` với ngày thuần giữ trải nghiệm bao gồm ngày cuối; `to` timestamp là exclusive. Không trộn hai cặp trường. Báo cáo cũ được migration đánh dấu `legacy-inclusive`, không thay stats/from/to/generatedAt. Mỗi báo cáo mới giữ timezone riêng trong snapshot. PM chỉ sửa tiêu đề/nội dung khi báo cáo còn nháp; **Lưu & chia sẻ** là bước publish, sau đó báo cáo là snapshot bất biến (API trả 409 `REPORT_SHARED` khi sửa). Cần cập nhật thì tạo báo cáo mới.

U026 dùng capacity tuần nếu có, nếu thiếu thì dùng `membership.weeklyHours` đã cấu hình (schema mặc định công khai 20 giờ). UI nêu rõ nguồn mặc định. Không có cả hai dữ kiện thì capacity là `null`, tỷ lệ chưa xác định và không kết luận quá tải từ mẫu số giả. Số 0 được giữ nguyên. Đây là quy tắc dữ liệu mặc định, không phải khẳng định đã đo được 20 giờ khả dụng thực tế.

Mỗi luật U026 có công tắc riêng: quá hạn (`overdue`, `overdueDays`), bị chặn bởi việc quá hạn (`blockedByOverdue`), quá tải (`overload`, `overloadPct`), đến hạn trong 24 giờ (`dueSoon`, `dueSoonProgressPct`) và chờ kiểm duyệt lâu (`reviewStale`, `reviewStaleDays`). Thiếu khóa trong cấu hình cũ nghĩa là luật đang bật. Tắt một luật không được làm mất cảnh báo của luật khác.

U027 phân biệt phủ định hành động chính với yêu cầu âm trong mục đích/tiêu chí; giữ tên/hạn chưa chắc chắn ở trạng thái trống. Ngày “tuần sau” tính theo tuần lịch bắt đầu thứ Hai. Bộ hồi quy phát triển không thay thế đánh giá precision của hai người chấm.
