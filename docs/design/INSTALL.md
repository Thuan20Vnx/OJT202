# Cài đặt và bàn giao TaskFlow

Version 2026-10-29; chạy lệnh tại thư mục chứa package.json gốc (ví dụ `D:\OJT\Project\OJT202`), không cần thư mục con tên taskflow. Yêu cầu Node >=24.15.0 để chạy backend TypeScript; CI dùng Node 24. Giữ cả `shared/`, migrations và lockfile khi sao chép.

## Máy mới — PowerShell

```powershell
npm run setup
npm run dev
```

`npm run setup` cài các gói theo lockfile và tạo lại Prisma Client. Chạy lại lệnh này sau khi pull có thay đổi dependency hoặc Prisma schema. Dừng phiên dev trước khi cài, nhất là trên Windows.

Mặc định cho máy mới: web :5173, backend :4000, AIService :5000, PostgreSQL nhúng và hộp thư outbox. Khi cần tùy chỉnh, sao chép các file `.env.example` trong `BackEnd/`, `AIService/` và `FrontEnd/` thành `.env` tương ứng nếu chưa có. Đặt JWT_SECRET riêng. DATABASE_URL trống dùng PostgreSQL nhúng. DATABASE_URL có giá trị dùng PostgreSQL được cấu hình. Không đưa URL/password vào Git hoặc báo cáo.

Mở web mặc định tại `http://localhost:5173`. Địa chỉ trên trình duyệt phải trùng `CLIENT_URL` của backend, kể cả host và port: `localhost` và `127.0.0.1` là hai origin khác nhau. Nếu dùng `http://127.0.0.1:5173`, dừng phiên dev rồi chạy trong PowerShell:

```powershell
$env:CLIENT_URL = 'http://127.0.0.1:5173'
npm run dev
```

Giữ cùng địa chỉ khi đăng nhập/tải lại. Origin khác cấu hình khiến request đăng nhập/refresh bị từ chối. Khi đổi lại localhost trong cùng terminal, đặt `$env:CLIENT_URL = 'http://localhost:5173'` rồi khởi động lại phiên dev.

Để bật đăng nhập Google, tạo OAuth Client ID loại Web trong Google Cloud Console, thêm `http://localhost:5173` vào Authorized JavaScript origins, rồi đặt cùng Client ID vào `VITE_GOOGLE_CLIENT_ID` trong `FrontEnd/.env` và `GOOGLE_CLIENT_ID` trong `BackEnd/.env`. Sau khi sửa `FrontEnd/.env`, khởi động lại Vite. Tài khoản Google mới được tạo TaskFlow sau khi đồng ý điều khoản; email Google phải được xác minh.

Backend tự chạy `prisma migrate deploy` khi connectDb; DB dev trống + SEED_DEMO=true có dữ liệu demo. DB đã có dữ liệu không reset tự động. Có thể dùng `npm --prefix BackEnd run db:migrate`; không dùng migrate reset với dữ liệu người dùng. Prisma generate chạy theo package install; nếu cần chạy lại trên Windows, dừng backend trước.

Demo dev: `mai.anh@nhom24.edu.vn` (Owner/PM), `nhu@nhom24.edu.vn` (Member), `khanh.linh@nhom24.edu.vn` (Viewer); mật khẩu `TaskFlow@2026` từ seed. Không dùng tài khoản demo ở production. MAIL_MODE=outbox xem `/dev/outbox`; đây là hộp thư giả lập local. Gmail SMTP cần cấu hình và nhận thư thật riêng theo README.

## Kiểm tra kỹ thuật

```powershell
npm --prefix FrontEnd run lint
npm run typecheck
npm test
npm run test:e2e
node scripts/generate-contract-docs.mjs
```

Test API/E2E tạo PostgreSQL và uploads tạm, không dùng DB dev. Windows E2E dùng Edge mặc định; Linux CI cài Chromium bằng `npx playwright install --with-deps chromium`. Build cảnh báo bundle lớn không có nghĩa build thất bại; cần đo thực tế trước tối ưu. Typecheck hiện hỗ trợ JS/TS hỗn hợp, không kiểm kiểu toàn bộ JS cũ.

## Production

`NODE_ENV=production`, `SEED_DEMO=false`, PostgreSQL thật, JWT_SECRET đủ mạnh, AI_SERVICE_KEY giống nhau ở backend/AIService, SMTP TLS, CLIENT_URL đúng HTTPS origin. Build frontend rồi chạy backend và AIService theo tiến trình riêng. `npm start` không tự đặt NODE_ENV. TRUST_PROXY chỉ định proxy thực tế, không tin mọi forwarded header.

Backup DB cùng UPLOAD_DIR nếu lưu local, hoặc toàn bộ object của bucket Supabase private nếu dùng SUPABASE_URL/SUPABASE_SERVICE_KEY/SUPABASE_BUCKET. Service key chỉ nằm ở backend; client tải qua API có kiểm quyền. Env/secret bàn giao qua kênh bảo mật riêng. Lập manifest/checksum và thử restore cả DB lẫn object ở môi trường cách ly trước khi tuyên bố đạt. Health `/api/health` chỉ là liveness, không xác nhận DB/AI readiness. Triển khai Render/Vercel và mail Gmail API xem README cùng docs/DEPLOY_VERCEL.md; cần bằng chứng URL HTTPS thật riêng.

## UAT và ma trận quyền Sprint 4

`npm run prepare:uat` tạo bộ chuẩn bị 6 slot, không tạo kết quả người thử. `npm run uat:sprint4 -- --minutes 120` chạy phiên local tạm để thao tác; giữ terminal mở. `npm run validate:security` chạy ma trận API/socket/file/RAG và chụp bốn vai trò qua trình duyệt. Xem [bộ bàn giao của Lộc](../sprint4-loc/README.md). Các lệnh này không dùng database/upload cloud của máy phát triển và không gọi AI trả phí.

## Xác nhận cài sạch bởi người khác

Người thực hiện: **chưa có xác nhận**. Máy/OS/Node: —. Git hash + source-manifest: —. Ngày giờ: —. Kết quả cài/đăng nhập/CRUD/upload/AI: —. Sai khác tài liệu và issue/retest: —. Đây là phần U034-T3 của Hoàng Anh; không ký thay hoặc dùng lần chạy của tác giả làm xác nhận độc lập.
